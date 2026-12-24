// oxlint-disable effecttsgo/node-builtin-import -- Holds a native SQLite lock on the file while its replacement is written.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";

import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  formatDatabaseMigrationProgress,
  SSH_LAUNCH_ENV,
} from "@t3tools/shared/databaseMigrationLog";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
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
import { checkDatabaseFile } from "./Migrations.ts";

// Room for the WAL and the server's next writes beside both copies.
const HEADROOM_BYTES = 1024 ** 3;
// The write lock on the old file outlasts the five-second busy timeout T3 Code processes set, so one
// that opened it before the rename fails to write instead of losing the write.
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
 * Copies the database into `copyPath`, an existing empty file, and renames that over it. Other
 * processes keep using the database: an open read transaction keeps SQLite from changing the main
 * file or resetting the WAL, so the copied file plus the WAL is the whole database. */
export const replaceDatabaseFile = Effect.fn("replaceDatabaseFile")(function* (
  dbPath: string,
  copyPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(dbPath);
  const close = (db: NodeSqlite.DatabaseSync) => {
    if (db.isOpen) db.close();
  };
  const attempt = <A>(stage: DatabaseRewriteError["stage"], run: () => A) =>
    Effect.try({
      try: run,
      catch: (cause) => new DatabaseRewriteError({ stage, dbPath, cause }),
    });
  // A CLI command that has the database open finishes soon.
  const whenFree = <A>(effect: Effect.Effect<A, DatabaseRewriteError>) =>
    Effect.retry(effect, { times: 20, schedule: Schedule.spaced("100 millis") });
  const open = Effect.acquireRelease(
    attempt("lock", () => new NodeSqlite.DatabaseSync(dbPath, { timeout: 0 })),
    (db) => Effect.sync(() => close(db)),
  );
  const copyFile = (source: string, destination: string) =>
    Effect.tryPromise({
      try: (signal) => copyIntoFile(source, destination, signal),
      catch: (cause) => new DatabaseRewriteError({ stage: "copy", dbPath, cause }),
    });
  const sync = (target: string, flag: "r" | "r+") =>
    Effect.scoped(Effect.flatMap(fs.open(target, { flag }), (file) => file.sync));
  const lock = yield* open;
  const snapshot = yield* open;
  yield* Effect.gen(function* () {
    yield* attempt("lock", () => {
      lock.exec("PRAGMA journal_mode = WAL");
      snapshot.exec("BEGIN");
      snapshot.prepare("SELECT count(*) FROM sqlite_schema").get();
    }).pipe(whenFree);
    yield* copyFile(dbPath, copyPath);
    yield* sync(copyPath, "r+");

    yield* attempt("lock", () => lock.exec("BEGIN IMMEDIATE")).pipe(whenFree);
    yield* copyFile(`${dbPath}-wal`, `${copyPath}-wal`);
    yield* attempt("copy", () => {
      const copy = new NodeSqlite.DatabaseSync(copyPath);
      try {
        const result = copy.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        if (result?.busy !== 0) throw new Error("Could not apply the WAL to the copy.");
      } finally {
        copy.close();
      }
    });
    yield* sync(copyPath, "r+");
    const dataVersion = () => lock.prepare("PRAGMA data_version").get()?.data_version;
    const copied = yield* attempt("lock", dataVersion);
    yield* Effect.gen(function* () {
      yield* Effect.promise(() => markNoCopyOnWrite(directory));
      // The WAL takes the folder's flag, and an update backup cannot clone files whose flags differ.
      const [folder, copy] = yield* Effect.promise(() =>
        Promise.all([isNoCopyOnWrite(directory), isNoCopyOnWrite(copyPath)]),
      );
      if (folder !== copy) return yield* new DatabaseRewriteError({ stage: "flag", dbPath });
      yield* attempt("lock", () => {
        if (snapshot.isOpen) {
          lock.exec("ROLLBACK");
          snapshot.close();
        }
        // Keep these together. SQLite leaves WAL mode only when no other connection is open, so a
        // write missing from the copy shows here or its connection makes the switch fail.
        if (dataVersion() !== copied) throw new Error("The database changed after it was copied.");
        const mode = lock.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode;
        if (mode !== "delete") throw new Error("The database is still in WAL mode.");
        // Blocks writes only. A command that already opened the old file can still read it.
        lock.exec("BEGIN IMMEDIATE");
      }).pipe(whenFree);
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
    Effect.onError(() =>
      Effect.sync(() => {
        close(snapshot);
        close(lock);
      }),
    ),
  );
  yield* Effect.sleep(OLD_FILE_LOCK_HOLD).pipe(
    Effect.andThen(Effect.sync(() => close(lock))),
    Effect.forkScoped,
  );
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
  const removeCopy = Effect.forEach(
    ["", "-wal", "-shm"],
    (suffix) => fs.remove(copyPath + suffix, { force: true }),
    { discard: true },
  );
  // An earlier attempt that was killed can have left a partial copy.
  yield* removeCopy;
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
  }).pipe(Effect.ensuring(removeCopy.pipe(Effect.ignore({ log: true }))));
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
    // The launch stops waiting after minutes and fails the connection; the copy can take longer.
    if ((yield* HostProcess.Environment)[SSH_LAUNCH_ENV] !== undefined) return;
    if (!(yield* Effect.promise(() => onBtrfs(dbPath)))) return;
    if (yield* Effect.promise(() => isNoCopyOnWrite(dbPath))) return;
    // Replacing a symlink would detach the database from where the user put it.
    const fs = yield* FileSystem.FileSystem;
    if (yield* fs.readLink(dbPath).pipe(Effect.isSuccess)) return;
    // Launchers with a fixed trial deadline would roll the update back, and repeat the copy, forever.
    const { fixedTrialDeadline } = yield* resolveServiceLauncherMode();
    if (fixedTrialDeadline) return;
    // Taking the lock checkpoints the WAL, which a build that cannot open this database must not do.
    yield* checkDatabaseFile(dbPath);
    const { size, mode } = yield* fs.stat(dbPath);
    yield* Ref.set(progress.value.current, STEP);
    // The desktop app and the service launcher wait longer while this shows.
    yield* Effect.log(formatDatabaseMigrationProgress(STEP)).pipe(
      Effect.annotateLogs({ step: "turn off btrfs copy-on-write for the database" }),
    );
    yield* rewrite(dbPath, Number(size), mode).pipe(
      Effect.ensuring(Ref.set(progress.value.current, null)),
      Effect.ensuring(Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE)),
    );
  },
  Effect.catch((cause) => Effect.logWarning("Database stays copy-on-write", { cause })),
);
