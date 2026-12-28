// oxlint-disable effecttsgo/node-builtin-import -- Effect has no free-space query, and the lock must be a native SQLite handle.
import * as NodeFS from "node:fs";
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
    step: Schema.Literals(["inspect", "reserve space for", "mark", "lock", "copy", "empty"]),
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
  { path: Schema.String, copyPath: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Rewriting the T3 Code database at ${this.path} did not finish. A complete copy is at ${this.copyPath}; do not delete it. Quit every other program that uses the database, then start the T3 Code server to finish.`;
  }
}

const FREE_SPACE_MARGIN_BYTES = 1024 ** 3;
// Fragmentation hardly matters below this size, so small databases skip the flag check too.
const MIN_DATABASE_BYTES = 64 * 1024 ** 2;
const STEP = { current: 1, total: 1, long: true };

/** Holds the database exclusively, outside WAL. Refuses while another connection is in use. */
const lockDatabase = (dbPath: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        // SQLite opens a file it cannot write as read-only, and then "locks" it without a lock.
        NodeFS.accessSync(dbPath, NodeFS.constants.W_OK);
        const database = new NodeSqlite.DatabaseSync(dbPath, { timeout: 0 });
        const expectNoWal = (pragma: string) => {
          const mode = database.prepare(pragma).get()?.journal_mode;
          if (mode !== "delete") throw new Error(`journal_mode is ${String(mode)}.`);
        };
        try {
          expectNoWal("PRAGMA journal_mode = delete");
          database.exec("BEGIN EXCLUSIVE");
          // Another process can turn WAL back on before the lock, and a copy would miss that WAL.
          expectNoWal("PRAGMA journal_mode");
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

const partialPathOf = (dbPath: string) => `${dbPath}.no-cow-partial`;
/** Exists only while it is complete, so the database can be filled from it again. */
const copyPathOf = (dbPath: string) => `${dbPath}.no-cow`;

const createPartialFile = Effect.fnUntraced(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const partialPath = partialPathOf(dbPath);
  const info = yield* fs.stat(dbPath);
  const { bavail, bsize } = yield* inspect(path.dirname(dbPath), (directory) =>
    NodeFSP.statfs(directory),
  );
  // The original can be compressed, but btrfs never compresses a No_COW file.
  if (bavail * bsize < Number(info.size) + FREE_SPACE_MARGIN_BYTES) {
    return yield* new DatabaseRewriteError({ step: "reserve space for", path: partialPath });
  }
  yield* fs.writeFile(partialPath, new Uint8Array(), { flag: "wx" });
  yield* fs.chmod(partialPath, info.mode & 0o777);
  yield* Effect.promise(() => setNoCopyOnWrite(partialPath, true));
  const marked = yield* Effect.promise(
    async () => !(await onBtrfs(partialPath)) || (await isNoCopyOnWrite(partialPath)),
  );
  if (!marked) return yield* new DatabaseRewriteError({ step: "mark", path: partialPath });
});

// These run as child processes: closing a descriptor this process opens on the database drops
// its SQLite lock.
const emptyDatabase = Effect.fnUntraced(function* (dbPath: string) {
  yield* Effect.promise(() => run("truncate", ["-s", "0", dbPath]));
  const { size } = yield* inspect(dbPath, (target) => NodeFSP.stat(target));
  if (size > 0) return yield* new DatabaseRewriteError({ step: "empty", path: dbPath });
});

const fillDatabase = Effect.fnUntraced(function* (dbPath: string) {
  const copyPath = copyPathOf(dbPath);
  yield* Effect.promise(() => setNoCopyOnWrite(dbPath, true));
  // Btrfs shares the blocks of two No_COW files, so this takes no second full copy.
  const filled = yield* Effect.promise(
    async () =>
      (await run("cp", ["--reflink=auto", copyPath, dbPath])) ??
      (await run("cp", [copyPath, dbPath])),
  );
  if (filled === undefined) return yield* new DatabaseRewriteError({ step: "copy", path: dbPath });
});

const removeCopy = Effect.fnUntraced(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Beside a No_COW database, so update backups can still clone the WAL together with it.
  yield* Effect.promise(() => markNoCopyOnWrite(path.dirname(dbPath)));
  yield* syncPath(dbPath);
  yield* fs.remove(copyPathOf(dbPath), { force: true });
});

const unfinished = (dbPath: string) => (cause: unknown) =>
  new UnfinishedRewriteError({ path: dbPath, copyPath: copyPathOf(dbPath), cause });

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

/** An interrupted fill leaves the file empty or shorter than its SQLite header says. */
const isWhole = (dbPath: string) =>
  inspect(dbPath, async (target) => {
    const file = await NodeFSP.open(target);
    try {
      const header = Buffer.alloc(32);
      const { bytesRead } = await file.read(header, 0, 32, 0);
      const pageSize = header.readUInt16BE(16);
      const bytes = header.readUInt32BE(28) * (pageSize === 1 ? 65_536 : pageSize);
      return bytesRead === 32 && bytes > 0 && bytes <= (await file.stat()).size;
    } finally {
      await file.close();
    }
  });

/** For a process that cannot finish the rewrite: opening an emptied database would start a new one. */
export const refuseUnfinishedRewrite = Effect.fn("refuseUnfinishedRewrite")(function* (
  dbPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(copyPathOf(dbPath)))) return;
  if (!(yield* isWhole(dbPath))) return yield* unfinished(dbPath)(undefined);
});

/** Fills a database that an earlier start emptied. The copy stays until that has worked. */
export const finishEarlierRewrite = Effect.fn("finishEarlierRewrite")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(copyPathOf(dbPath)))) return;
  yield* Effect.gen(function* () {
    if (yield* isWhole(dbPath)) {
      // A version without this check starts a new database in an emptied file.
      if ((yield* fs.stat(dbPath)).size < (yield* fs.stat(copyPathOf(dbPath))).size) {
        return yield* Effect.logWarning(
          "The database is smaller than the copy from an unfinished rewrite, so the copy was kept.",
          { copyPath: copyPathOf(dbPath) },
        );
      }
    } else {
      // SQLite cannot lock a partly filled file, but it can lock an empty one.
      yield* emptyDatabase(dbPath);
      yield* Effect.scoped(Effect.andThen(lockDatabase(dbPath), fillDatabase(dbPath)));
    }
    yield* removeCopy(dbPath);
  }).pipe(Effect.uninterruptible, reportProgress, Effect.mapError(unfinished(dbPath)));
});

/**
 * Rewrites the database through a complete copy. It keeps its file, because a process that has the
 * old file open would pair a replaced one with the new file's WAL and move commits into it.
 */
export const replaceContents = Effect.fn("replaceContents")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const partialPath = partialPathOf(dbPath);
  const copyPath = copyPathOf(dbPath);
  yield* fs.remove(partialPath, { force: true });
  yield* Effect.gen(function* () {
    yield* createPartialFile(dbPath);
    // Leaving WAL checkpoints it first, which can take minutes, so progress covers the lock too.
    yield* lockDatabase(dbPath);
    const copied = yield* Effect.promise((signal) => run("cp", [dbPath, partialPath], signal));
    if (copied === undefined) {
      return yield* new DatabaseRewriteError({ step: "copy", path: dbPath });
    }
    yield* syncPath(partialPath);
    yield* Effect.gen(function* () {
      yield* fs.rename(partialPath, copyPath);
      yield* syncPath(path.dirname(dbPath));
      yield* emptyDatabase(dbPath).pipe(
        Effect.catch(
          Effect.fnUntraced(function* (cause) {
            // Only this step proves that the original still has its contents.
            if (cause.step !== "empty") return yield* unfinished(dbPath)(cause);
            yield* fs.remove(copyPath, { force: true });
            return yield* cause;
          }),
        ),
      );
      yield* fillDatabase(dbPath).pipe(Effect.mapError(unfinished(dbPath)));
    }).pipe(Effect.uninterruptible);
  }).pipe(
    Effect.ensuring(Effect.ignore(fs.remove(partialPath, { force: true }))),
    Effect.scoped,
    Effect.andThen(Effect.ignore(removeCopy(dbPath), { log: true })),
    reportProgress,
  );
});

const convert = Effect.fnUntraced(
  function* (dbPath: string) {
    // The trial's backup keeps the old blocks in use, and a rollback could not clone it back.
    if (yield* isUpdateTrial()) return;
    // The rewrite marks and measures the folder of the file, which a symlink hides.
    const info = yield* inspect(dbPath, (target) => NodeFSP.lstat(target));
    if (!info.isFile() || info.size < MIN_DATABASE_BYTES) return;
    if (yield* Effect.promise(() => isNoCopyOnWrite(dbPath))) return;
    // A server older than the database refuses to start; it must not copy it first.
    yield* checkDatabaseFile(dbPath);
    yield* replaceContents(dbPath);
  },
  Effect.catch(
    Effect.fnUntraced(function* (cause) {
      if (cause._tag === "UnfinishedRewriteError") return yield* cause;
      yield* Effect.logWarning(
        "Could not rewrite the database without btrfs copy-on-write. The next start tries again.",
        { cause },
      );
    }),
  ),
);

/**
 * Btrfs sets No_COW only on empty files, so a database from before its folder was marked keeps
 * fragmenting until it is rewritten. Run while owning the T3 home, before anything opens it. Fails
 * only when the database is not safe to open; otherwise the original stays in use.
 */
export const rewriteNoCopyOnWrite = Effect.fn("rewriteNoCopyOnWrite")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* Effect.promise(() => onBtrfs(path.dirname(dbPath))))) return;
  if (!(yield* fs.exists(dbPath))) return;
  yield* finishEarlierRewrite(dbPath);
  if (yield* fs.exists(copyPathOf(dbPath))) return;
  yield* convert(dbPath);
});
