// oxlint-disable effecttsgo/node-builtin-import -- The lock is a native SQLite handle that outlives the rewrite, and Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";

import {
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import { copyToNoCopyOnWriteFile, markNoCopyOnWrite, readCopyOnWrite } from "../noCopyOnWrite.ts";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

/**
 * Btrfs sets No_COW only on empty files, so a database from before its folder was marked stays
 * copy-on-write and fragments with every write. Only a start can replace the file, and reading
 * the flag takes a process, so a running server reads it once and records the answer as a file
 * in the state directory. Later starts find it in a listing they read anyway.
 */
export const COPY_ON_WRITE_DATABASE_MARKER = "database-copy-on-write";
// The database needs no rewrite, so no later start reads the flag again.
const CHECKED_MARKER = "database-copy-on-write-checked";

// Longer than the five seconds a connection from another process waits for a lock.
const OLD_FILE_LOCK_HOLD = "6 seconds";
const FREE_SPACE_HEADROOM_BYTES = 64 * 1024 ** 2;
const REWRITE_STEP = { current: 1, total: 1, long: true } as const;

let checked = false;

export const noteStateDirectoryEntries = (entries: ReadonlyArray<string>) => {
  checked = entries.includes(COPY_ON_WRITE_DATABASE_MARKER) || entries.includes(CHECKED_MARKER);
};

export const markCopyOnWriteDatabase = Effect.fn("markCopyOnWriteDatabase")(
  function* (dbPath: string) {
    if (checked || (yield* HostProcess.Platform) !== "linux") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const copyOnWrite = yield* Effect.promise(() => readCopyOnWrite(dbPath));
    if (copyOnWrite === undefined) return;
    yield* fs.writeFileString(
      path.join(path.dirname(dbPath), copyOnWrite ? COPY_ON_WRITE_DATABASE_MARKER : CHECKED_MARKER),
      "",
    );
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not check the database's copy-on-write flag", { cause }),
  ),
);

// Refused while any other connection has the file open. Exclusive locking mode keeps the lock
// after the transaction, and the checkpoint leaves the whole database in the main file.
const lockAndCheckpoint = (file: string) =>
  Effect.sync(() => {
    let db: NodeSqlite.DatabaseSync | undefined;
    try {
      db = new NodeSqlite.DatabaseSync(file);
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      db.exec("BEGIN EXCLUSIVE");
      db.exec("COMMIT");
      if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy === 0) return db;
    } catch {
      // Busy, damaged or not a database: the normal open reports it.
    }
    db?.close();
    return undefined;
  });

/**
 * Copies the database into a new No_COW file and renames it into place. Call as the owner of the
 * T3 home, before the database opens. Every failure leaves the database as it was; the marker
 * stays, so the next start tries again.
 */
export const rewriteCopyOnWriteDatabase = Effect.fn("rewriteCopyOnWriteDatabase")(
  function* (dbPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const progress = yield* Effect.serviceOption(
      DatabaseMigrationProgress.DatabaseMigrationProgress,
    );
    const stateDirectory = path.dirname(dbPath);
    // One rename: the check is settled, so no later start reads the flag or comes here again.
    const settle = fs
      .rename(
        path.join(stateDirectory, COPY_ON_WRITE_DATABASE_MARKER),
        path.join(stateDirectory, CHECKED_MARKER),
      )
      .pipe(Effect.ignore);
    // SQLite keeps -wal and -shm beside the resolved file; renaming over a symlink would replace it.
    const resolved = yield* fs.realPath(dbPath);
    const directory = path.dirname(resolved);
    const staged = `${resolved}.no-cow`;
    // A start that was stopped during the copy leaves it behind.
    yield* fs.remove(staged, { force: true });
    const copyOnWrite = yield* Effect.promise(() => readCopyOnWrite(resolved));
    if (copyOnWrite !== true) {
      if (copyOnWrite === false) yield* settle;
      return;
    }

    // Before the lock: a start that cannot make the copy should not pay for a checkpoint. The
    // checkpoint can grow the main file by at most the WAL.
    const walSize = yield* fs.stat(`${resolved}-wal`).pipe(
      Effect.map((wal) => Number(wal.size)),
      Effect.orElseSucceed(() => 0),
    );
    const neededBytes =
      Number((yield* fs.stat(resolved)).size) + walSize + FREE_SPACE_HEADROOM_BYTES;
    const volume = yield* Effect.promise(() => NodeFSP.statfs(directory));
    if (volume.bavail * volume.bsize < neededBytes) {
      yield* Effect.logWarning(
        "The database is still copy-on-write: its folder has too little free space for a second copy. The next start tries again.",
        { directory, neededBytes },
      );
      return;
    }
    const lock = yield* Effect.acquireRelease(lockAndCheckpoint(resolved), (db) =>
      Effect.sync(() => {
        if (db?.isOpen) db.close();
      }),
    );
    if (lock === undefined) {
      yield* Effect.logWarning(
        "The database is still copy-on-write: another program has it open. The next start tries again.",
      );
      return;
    }

    // Clients waiting for this server read these lines as a running upgrade. A finished line would
    // end their wait for the migrations that can follow, so the copy logs none.
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
    yield* Effect.log(formatDatabaseMigrationProgress(REWRITE_STEP)).pipe(
      Effect.annotateLogs({ step: "Rewriting the database as a No_COW file" }),
    );
    if (Option.isSome(progress)) yield* Ref.set(progress.value.current, REWRITE_STEP);
    const replaced = yield* Effect.gen(function* () {
      // Interruption stops cp, so a server asked to stop during the copy does.
      if (!(yield* Effect.promise((signal) => copyToNoCopyOnWriteFile(resolved, staged, signal)))) {
        return false;
      }
      yield* Effect.scoped(Effect.flatMap(fs.open(staged, { flag: "r+" }), (file) => file.sync));
      // Both are empty after the checkpoint. Removed so the next WAL is created No_COW too:
      // btrfs cannot reflink files with differing flags into one backup folder.
      yield* fs.remove(`${resolved}-wal`, { force: true });
      yield* fs.remove(`${resolved}-shm`, { force: true });
      yield* fs.rename(staged, resolved);
      return true;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Rewriting the database failed", { cause }).pipe(Effect.as(false)),
      ),
      Effect.onInterrupt(() => fs.remove(staged, { force: true }).pipe(Effect.ignore)),
      Effect.ensuring(
        Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void,
      ),
    );
    if (!replaced) {
      lock.close();
      yield* fs.remove(staged, { force: true }).pipe(Effect.ignore);
      yield* Effect.logWarning(
        "The database is still copy-on-write: it could not be copied into a No_COW file. The next start tries again.",
      );
      return;
    }
    yield* Effect.promise(() => markNoCopyOnWrite(directory));
    yield* Effect.scoped(
      Effect.flatMap(fs.open(directory, { flag: "r" }), (file) => file.sync),
    ).pipe(Effect.ignore);
    yield* settle;
    yield* Effect.log("Rewrote the database as a No_COW file, so btrfs stops fragmenting it");
    // A process that opened the old file before the rename waits for this lock. Hold it until
    // that wait has failed: released earlier, the process would write to the unlinked file.
    yield* Effect.sleep(OLD_FILE_LOCK_HOLD).pipe(
      Effect.andThen(Effect.sync(() => lock.close())),
      Effect.forkScoped,
    );
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not rewrite the copy-on-write database", { cause }),
  ),
);
