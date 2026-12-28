// oxlint-disable effecttsgo/node-builtin-import -- Effect has no free-space query, and the lock must be a native SQLite handle.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";

import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { isUpdateTrial } from "../cloud/serviceLauncherClient.ts";
import {
  isNoCopyOnWrite,
  markNoCopyOnWrite,
  onBtrfs,
  run,
  setNoCopyOnWrite,
} from "../noCopyOnWrite.ts";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import { checkDatabaseFile } from "./Migrations.ts";

class DatabaseRewriteError extends Schema.TaggedError<DatabaseRewriteError>()(
  "DatabaseRewriteError",
  {
    step: Schema.Literals(["inspect", "reserve space for", "mark", "lock", "copy", "cut"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not ${this.step} the database file at ${this.path}.`;
  }
}

class UnfinishedRewriteError extends Schema.TaggedError<UnfinishedRewriteError>()(
  "UnfinishedRewriteError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `An earlier start replaced the T3 Code database, but could not lock the old file at ${this.path}. Another program that still has it open could overwrite new data, so T3 Code cannot start. Quit every other program that uses the database, then start T3 Code again.`;
  }
}

const FREE_SPACE_MARGIN_BYTES = 1024 ** 3;
const CUT_BYTES = 4096;
// SQLite refuses to checkpoint into a cut file only when the database is larger than its WAL.
// Fragmentation hardly matters below this size.
const MIN_DATABASE_BYTES = 64 * 1024 ** 2;
const STEP = { current: 1, total: 1, long: true };

/** Refuses while another connection is in use. A database outside WAL stays locked until closed. */
const openDatabase = (dbPath: string, journalMode: "delete" | "wal") =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        // SQLite opens a file it cannot write as read-only, and then "locks" it without a lock.
        NodeFS.accessSync(dbPath, NodeFS.constants.W_OK);
        const database = new NodeSqlite.DatabaseSync(dbPath, { timeout: 0 });
        const expectMode = (pragma: string) => {
          const mode = database.prepare(pragma).get()?.journal_mode;
          if (mode !== journalMode) throw new Error(`journal_mode is ${String(mode)}.`);
        };
        try {
          expectMode(`PRAGMA journal_mode = ${journalMode}`);
          if (journalMode === "delete") {
            database.exec("BEGIN EXCLUSIVE");
            // Another process can turn WAL back on before the lock, and a copy would miss that WAL.
            // Exclusive locking mode has no such gap, but leaves a journal beside the new file.
            expectMode("PRAGMA journal_mode");
          }
          return database;
        } catch (cause) {
          database.close();
          throw cause;
        }
      },
      catch: (cause) => new DatabaseRewriteError({ step: "lock", path: dbPath, cause }),
    }),
    (database) => Effect.sync(() => database.close()),
  );

const inspect = <A>(path: string, evaluate: (path: string) => Promise<A>) =>
  Effect.tryPromise({
    try: () => evaluate(path),
    catch: (cause) => new DatabaseRewriteError({ step: "inspect", path, cause }),
  });

const syncPath = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.scoped(Effect.flatMap(fs.open(path, { flag: "r" }), (file) => file.sync));
});

const copyPathOf = (dbPath: string) => `${dbPath}.no-cow`;
const oldPathOf = (dbPath: string) => `${copyPathOf(dbPath)}-old`;

// With the journals, or SQLite could replay one from a killed attempt into the next copy.
const removeLeftovers = Effect.fnUntraced(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.forEach(
    ["", "-journal", "-wal", "-shm", "-old"],
    (suffix) => fs.remove(copyPathOf(dbPath) + suffix, { force: true }),
    { discard: true },
  );
});

const createCopyFile = Effect.fnUntraced(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const copyPath = copyPathOf(dbPath);
  const info = yield* fs.stat(dbPath);
  const size = Number(info.size);
  const { bavail, bsize } = yield* inspect(path.dirname(dbPath), (directory) =>
    NodeFSP.statfs(directory),
  );
  // The original can be compressed, but btrfs never compresses a No_COW file.
  if (bavail * bsize < size + FREE_SPACE_MARGIN_BYTES) {
    return yield* new DatabaseRewriteError({ step: "reserve space for", path: copyPath });
  }
  yield* fs.writeFile(copyPath, new Uint8Array(), { flag: "wx" });
  yield* fs.chmod(copyPath, info.mode & 0o777);
  yield* Effect.promise(() => setNoCopyOnWrite(copyPath, true));
  const marked = yield* Effect.promise(
    async () => !(await onBtrfs(copyPath)) || (await isNoCopyOnWrite(copyPath)),
  );
  if (!marked) return yield* new DatabaseRewriteError({ step: "mark", path: copyPath });
});

const fillCopyFile = Effect.fnUntraced(function* (dbPath: string) {
  const copyPath = copyPathOf(dbPath);
  // Closing a descriptor this process opens on the database would drop the lock.
  const copied = yield* Effect.promise((signal) => run("cp", [dbPath, copyPath], signal));
  if (copied === undefined) return yield* new DatabaseRewriteError({ step: "copy", path: dbPath });
  yield* syncPath(copyPath);
  // Now, because the switch needs an exclusive lock that the server's connections would wait for.
  yield* Effect.scoped(openDatabase(copyPath, "wal"));
});

const swapFiles = Effect.fnUntraced(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.link(dbPath, oldPathOf(dbPath));
  yield* fs.rename(copyPathOf(dbPath), dbPath);
});

/**
 * Makes the old file unusable. SQLite would pair it with the new file's WAL in a process that
 * opened it before the rename and queries it after the lock is gone. Cutting it also frees its
 * space. An empty file is not an option: SQLite deletes a WAL that it finds beside one.
 */
const cutOldFile = Effect.fnUntraced(function* (dbPath: string) {
  const directory = (yield* Path.Path).dirname(dbPath);
  const oldPath = oldPathOf(dbPath);
  // Beside a No_COW database, so update backups can still clone the WAL together with it.
  yield* Effect.promise(() => markNoCopyOnWrite(directory));
  // A power loss must not bring back the old file under the database's name once it is cut.
  yield* syncPath(directory);
  const cut = yield* Effect.promise((signal) =>
    run("truncate", ["--no-create", "-s", String(CUT_BYTES), oldPath], signal),
  );
  if (cut === undefined) return yield* new DatabaseRewriteError({ step: "cut", path: oldPath });
  yield* removeLeftovers(dbPath);
});

/** Shows the copy as an upgrade step, which clients already wait for. */
const reportProgress = Effect.fnUntraced(function* <A, E, R>(copy: Effect.Effect<A, E, R>) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const report = (step: typeof STEP | null) =>
    Option.isSome(progress) ? Ref.set(progress.value.current, step) : Effect.void;
  yield* report(STEP);
  yield* Effect.log(formatDatabaseMigrationProgress(STEP)).pipe(
    Effect.annotateLogs({ step: "Rewrite the database without btrfs copy-on-write" }),
  );
  return yield* copy.pipe(
    Effect.ensuring(Effect.andThen(report(null), Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE))),
  );
});

/**
 * Locks and cuts an old file that is still usable because an earlier start stopped after the rename.
 * Fails without the lock: a process that still uses the old file could then move the new file's WAL
 * into it.
 */
export const finishEarlierRewrite = Effect.fn("finishEarlierRewrite")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const oldPath = oldPathOf(dbPath);
  const stat = (file: string) => inspect(file, (target) => NodeFSP.stat(target, { bigint: true }));
  yield* Effect.gen(function* () {
    if (!(yield* fs.exists(oldPath))) return;
    const old = yield* stat(oldPath);
    // Before the rename, both names are links to the one database, which must not be cut.
    if (old.ino === (yield* stat(dbPath)).ino) return;
    // Already cut, but not removed.
    if (old.size <= CUT_BYTES) return yield* Effect.ignore(removeLeftovers(dbPath));
    yield* openDatabase(oldPath, "delete").pipe(
      Effect.andThen(Effect.ignore(cutOldFile(dbPath), { log: true })),
      reportProgress,
    );
  }).pipe(Effect.mapError((cause) => new UnfinishedRewriteError({ path: oldPath, cause })));
});

/**
 * Replaces the database with a copy in a new file, which btrfs can mark No_COW while it is empty.
 * A failure before the rename leaves the original in place. After it, the old file stays locked
 * until the scope closes, whatever happens to the cut.
 */
export const replaceDatabaseFile = Effect.fn("replaceDatabaseFile")(function* (dbPath: string) {
  const lock = yield* Scope.fork(yield* Effect.scope);
  const undo = Effect.andThen(Effect.ignore(removeLeftovers(dbPath)), Scope.close(lock, Exit.void));
  yield* removeLeftovers(dbPath);
  yield* createCopyFile(dbPath).pipe(
    // Leaving WAL checkpoints it first, which can take minutes, so progress covers the lock too.
    Effect.andThen(openDatabase(dbPath, "delete").pipe(Scope.provide(lock))),
    Effect.andThen(fillCopyFile(dbPath)),
    Effect.onError(() => undo),
    // An interrupted rename can still happen, and undoing it would lose the link to an uncut file.
    Effect.andThen(
      swapFiles(dbPath).pipe(
        Effect.onError(() => undo),
        Effect.uninterruptible,
      ),
    ),
    Effect.andThen(Effect.ignore(cutOldFile(dbPath), { log: true })),
    reportProgress,
  );
});

const convert = Effect.fnUntraced(
  function* (dbPath: string) {
    // The trial's backup keeps the old blocks in use, and a rollback could not clone it back.
    if (yield* isUpdateTrial()) return;
    // Renaming over a symlink would replace the link.
    const info = yield* inspect(dbPath, (target) => NodeFSP.lstat(target));
    if (!info.isFile() || info.size < MIN_DATABASE_BYTES) return;
    if (yield* Effect.promise(() => isNoCopyOnWrite(dbPath))) return;
    // A server older than the database refuses to start; it must not copy it first.
    yield* checkDatabaseFile(dbPath);
    yield* replaceDatabaseFile(dbPath);
  },
  Effect.catch((cause) =>
    Effect.logWarning(
      "Could not rewrite the database without btrfs copy-on-write. The next start tries again.",
      { cause },
    ),
  ),
);

/**
 * Btrfs sets No_COW only on empty files, so a database from before its folder was marked keeps
 * fragmenting until it is rewritten. Run while owning the T3 home, before anything opens it, in a
 * scope that closes after the server's own connections. Fails only when the database is not safe to
 * open; a conversion that does not work leaves the original in use.
 */
export const rewriteNoCopyOnWrite = Effect.fn("rewriteNoCopyOnWrite")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* Effect.promise(() => onBtrfs(path.dirname(dbPath))))) return;
  if (!(yield* fs.exists(dbPath))) return;
  yield* finishEarlierRewrite(dbPath);
  yield* convert(dbPath);
});
