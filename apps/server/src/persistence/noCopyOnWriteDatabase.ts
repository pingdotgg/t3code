// oxlint-disable effecttsgo/node-builtin-import -- Holds a native SQLite lock on the file while its replacement is written.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";

import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { resolveServiceLauncherMode } from "../cloud/serviceLauncherClient.ts";
import {
  copyIntoFile,
  isNoCopyOnWrite,
  markNoCopyOnWrite,
  onBtrfs,
  setNoCopyOnWrite,
} from "../noCopyOnWrite.ts";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import { BUILD_MIGRATION_HEAD, checkDatabaseFile } from "./Migrations.ts";

// Room for the WAL and the server's next writes beside both copies.
const HEADROOM_BYTES = 1024 ** 3;
// Outlasts the five-second busy timeout every T3 Code process sets on this database.
const OLD_FILE_LOCK_HOLD = "6 seconds";
const STEP = { current: 1, total: 1, long: true };

export class DatabaseRewriteError extends Schema.TaggedError<DatabaseRewriteError>()(
  "DatabaseRewriteError",
  {
    stage: Schema.Literals(["space", "flag", "lock", "copy"]),
    dbPath: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not turn off btrfs copy-on-write for ${this.dbPath} (${this.stage}). The database is unchanged and the next start tries again.`;
  }
}

/**
 * Copies the database into `copyPath`, an existing empty file, and renames that over it. The
 * exclusive lock refuses while another process has the database in use. After the rename it stays on
 * the old file for a while, so a process that was waiting for it fails instead of writing there.
 */
export const replaceDatabaseFile = Effect.fn("replaceDatabaseFile")(function* (
  dbPath: string,
  copyPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(dbPath);
  const close = (db: NodeSqlite.DatabaseSync) =>
    Effect.sync(() => {
      if (db.isOpen) db.close();
    });
  const lock = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(dbPath, { timeout: 0 });
        try {
          // Leaving WAL folds it into the main file, so that file is the whole database. Exclusive
          // locking mode would leave a journal at the new file's path and delete it on close.
          db.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;");
          const mode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
          if (mode !== "delete") throw new Error("The database is still in WAL mode.");
          return db;
        } catch (cause) {
          db.close();
          throw cause;
        }
      },
      catch: (cause) => new DatabaseRewriteError({ stage: "lock", dbPath, cause }),
    }),
    close,
  );
  const sync = (target: string, flag: "r" | "r+") =>
    Effect.scoped(Effect.flatMap(fs.open(target, { flag }), (file) => file.sync));
  yield* Effect.gen(function* () {
    // A crashed process can leave its WAL index, which would stay copy-on-write.
    yield* fs.remove(`${dbPath}-shm`, { force: true });
    yield* Effect.tryPromise({
      try: (signal) => copyIntoFile(dbPath, copyPath, signal),
      catch: (cause) => new DatabaseRewriteError({ stage: "copy", dbPath, cause }),
    });
    yield* sync(copyPath, "r+");
    yield* Effect.gen(function* () {
      yield* Effect.promise(() => markNoCopyOnWrite(directory));
      // The WAL takes the folder's flag, and an update backup cannot clone files whose flags differ.
      const [folder, copy] = yield* Effect.promise(() =>
        Promise.all([isNoCopyOnWrite(directory), isNoCopyOnWrite(copyPath)]),
      );
      if (folder !== copy) return yield* new DatabaseRewriteError({ stage: "flag", dbPath });
      yield* fs.rename(copyPath, dbPath);
    }).pipe(
      Effect.onError(() => Effect.promise(() => setNoCopyOnWrite(directory, false))),
      // A stop during the rename must not unmark the folder of the new file.
      Effect.uninterruptible,
    );
    // Until the rename is durable, a crash could pair the old file with the new one's WAL.
    yield* sync(directory, "r");
  }).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        Effect.fail(new DatabaseRewriteError({ stage: "copy", dbPath, cause })),
    }),
    Effect.onError(() => close(lock)),
  );
  yield* Effect.sleep(OLD_FILE_LOCK_HOLD).pipe(Effect.andThen(close(lock)), Effect.forkScoped);
});

const rewrite = Effect.fn("rewriteNoCopyOnWriteDatabase")(function* (
  dbPath: string,
  size: number,
  mode: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(dbPath);
  const copyPath = `${dbPath}.no-cow`;
  // An earlier attempt that was killed can have left a partial copy.
  yield* fs.remove(copyPath, { force: true });
  const { bavail, bsize } = yield* Effect.tryPromise({
    try: () => NodeFSP.statfs(directory),
    catch: (cause) => new DatabaseRewriteError({ stage: "space", dbPath, cause }),
  });
  if (bavail * bsize < size + HEADROOM_BYTES) {
    return yield* new DatabaseRewriteError({ stage: "space", dbPath });
  }
  yield* Effect.gen(function* () {
    // The copy takes its flag from the folder. If the folder cannot be marked, every start would copy
    // the database for nothing. It stays unmarked during the copy, in case that is killed.
    yield* Effect.promise(() => markNoCopyOnWrite(directory)).pipe(
      Effect.andThen(fs.writeFile(copyPath, new Uint8Array(), { flag: "wx", mode: 0o600 })),
      Effect.ensuring(Effect.promise(() => setNoCopyOnWrite(directory, false))),
      Effect.uninterruptible,
    );
    yield* fs.chmod(copyPath, mode & 0o777);
    if (!(yield* Effect.promise(() => isNoCopyOnWrite(copyPath)))) {
      return yield* new DatabaseRewriteError({ stage: "flag", dbPath });
    }
    yield* replaceDatabaseFile(dbPath, copyPath);
  }).pipe(Effect.ensuring(fs.remove(copyPath, { force: true }).pipe(Effect.ignore({ log: true }))));
});

/**
 * Btrfs turns copy-on-write off only for empty files, so a database created before its folder was
 * marked is copied once into a new file. Runs only in the server, which owns the T3 home and
 * provides the progress service: a CLI command must not wait for the copy.
 */
export const useNoCopyOnWriteDatabase = Effect.fn("useNoCopyOnWriteDatabase")(
  function* (dbPath: string) {
    const progress = yield* Effect.serviceOption(
      DatabaseMigrationProgress.DatabaseMigrationProgress,
    );
    if (Option.isNone(progress)) return;
    if (!(yield* Effect.promise(() => onBtrfs(dbPath)))) return;
    if (yield* Effect.promise(() => isNoCopyOnWrite(dbPath))) return;
    // Replacing a symlink would detach the database from where the user put it.
    const fs = yield* FileSystem.FileSystem;
    if (yield* fs.readLink(dbPath).pipe(Effect.isSuccess)) return;
    // Launchers with a fixed trial deadline would roll the update back, and repeat the copy, forever.
    const { fixedTrialDeadline } = yield* resolveServiceLauncherMode();
    if (fixedTrialDeadline) return;
    // Taking the lock checkpoints the WAL, which a build that cannot open this database must not do.
    const { latest } = yield* checkDatabaseFile(dbPath);
    const { size, mode } = yield* fs.stat(dbPath);
    yield* Ref.set(progress.value.current, STEP);
    // Remote launches, the desktop app and the service launcher wait longer while this shows.
    yield* Effect.log(formatDatabaseMigrationProgress(STEP)).pipe(
      Effect.annotateLogs({ step: "turn off btrfs copy-on-write for the database" }),
    );
    yield* rewrite(dbPath, Number(size), mode).pipe(
      Effect.ensuring(Ref.set(progress.value.current, null)),
      Effect.ensuring(
        // Pending migrations log this line themselves; SSH launches stop waiting at the first one.
        latest < BUILD_MIGRATION_HEAD
          ? Effect.void
          : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE),
      ),
    );
  },
  Effect.catch((cause) => Effect.logWarning("Database stays copy-on-write", { cause })),
);
