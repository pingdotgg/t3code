// oxlint-disable effecttsgo/node-builtin-import -- Effect has no free-space query, and the lock must be a native SQLite handle.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";

import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { isUpdateTrial } from "../cloud/serviceLauncherClient.ts";
import { isNoCopyOnWrite, markNoCopyOnWrite, onBtrfs, setNoCopyOnWrite } from "../noCopyOnWrite.ts";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import { missingDatabaseError } from "./databaseMigrationHead.ts";
import { checkDatabaseFile } from "./Migrations.ts";

class DatabaseRewriteError extends Schema.TaggedError<DatabaseRewriteError>()(
  "DatabaseRewriteError",
  {
    step: Schema.Literals(["inspect", "reserve space for", "mark", "lock", "copy"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not ${this.step} the database file at ${this.path}.`;
  }
}

export class UnfinishedRewriteError extends Schema.TaggedError<UnfinishedRewriteError>()(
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
const COPY_CHUNK_BYTES = 4 * 1024 ** 2;
const SQLITE_HEADER_BYTES = 100;
const JOURNAL_MAGIC = Buffer.from("d9d505f920a163d7", "hex");
const STEP = { current: 1, total: 1, long: true };

/** Holds the database exclusively, outside WAL. Refuses while another connection is in use. */
const lockDatabase = (dbPath: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const database = new NodeSqlite.DatabaseSync(dbPath, { timeout: 0 });
        const expectMode = (pragma: string, expected: string) => {
          const mode = database.prepare(pragma).get()?.journal_mode;
          if (mode !== expected) throw new Error(`journal_mode is ${String(mode)}.`);
        };
        try {
          expectMode("PRAGMA journal_mode = delete", "delete");
          // Locking an empty database starts a journal. Filling it drops the lock, and closing this
          // connection would then delete the journal file of a process that writes since.
          expectMode("PRAGMA journal_mode = memory", "memory");
          database.exec("BEGIN EXCLUSIVE");
          // Another process can turn WAL back on before the lock, and a copy would miss that WAL.
          expectMode("PRAGMA journal_mode", "memory");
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

/** SQLITE_CORRUPT or SQLITE_NOTADB, with or without an extended code. */
const isDamaged = ({ cause }: DatabaseRewriteError) =>
  cause instanceof Error && "errcode" in cause && [11, 26].includes(Number(cause.errcode) & 0xff);

const inspect = <A>(path: string, evaluate: (path: string) => Promise<A>) =>
  Effect.tryPromise({
    try: () => evaluate(path),
    catch: (cause) => new DatabaseRewriteError({ step: "inspect", path, cause }),
  });

/**
 * Closing any descriptor of the database drops this process's SQLite lock on it, so open this before
 * the lock. SQLite "locks" a file it cannot write without a lock; opening one here fails instead.
 */
const openFile = (path: string, flags: string, mode?: number) =>
  Effect.acquireRelease(
    inspect(path, (target) => NodeFSP.open(target, flags, mode)),
    (file) => Effect.promise(() => file.close()),
  );

const syncPath = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.scoped(Effect.flatMap(fs.open(path, { flag: "r" }), (file) => file.sync));
});

const partialPathOf = (dbPath: string) => `${dbPath}.no-cow-partial`;
/** Exists only while it is complete, so the database can be filled from it again. */
const copyPathOf = (dbPath: string) => `${dbPath}.no-cow`;

// Node deletes the target of a failed copy, which it cannot do to a file it knows only by this path.
const descriptorPath = (file: NodeFSP.FileHandle) => `/proc/self/fd/${file.fd}`;

const openPartialFile = Effect.fnUntraced(function* (dbPath: string) {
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
  const partial = yield* openFile(partialPath, "wx", info.mode & 0o777);
  yield* Effect.promise(() => setNoCopyOnWrite(partialPath, true));
  const marked = yield* Effect.promise(
    async () => !(await onBtrfs(partialPath)) || (await isNoCopyOnWrite(partialPath)),
  );
  if (!marked) return yield* new DatabaseRewriteError({ step: "mark", path: partialPath });
  return partial;
});

// This process does all the writing. A child process could outlive it and its lock, and then write
// to a database that a later start already uses.
const copyContents = (dbPath: string, source: NodeFSP.FileHandle, target: NodeFSP.FileHandle) =>
  Effect.tryPromise({
    try: async (signal) => {
      const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      for (let position = 0; ;) {
        signal.throwIfAborted();
        const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        const { bytesWritten } = await target.write(buffer, 0, bytesRead, position);
        // A short write is not an error yet; the next one reports why.
        position += bytesWritten;
      }
      await target.sync();
    },
    catch: (cause) => new DatabaseRewriteError({ step: "copy", path: dbPath, cause }),
  });

const fillDatabase = Effect.fnUntraced(function* (dbPath: string, database: NodeFSP.FileHandle) {
  yield* inspect(dbPath, () => database.truncate(0));
  yield* Effect.promise(() => setNoCopyOnWrite(dbPath, true));
  // Btrfs shares the blocks of two No_COW files, so this takes no second full copy. The lock ends
  // when Node closes the target, which is after the last write.
  yield* inspect(dbPath, () =>
    NodeFSP.copyFile(
      copyPathOf(dbPath),
      descriptorPath(database),
      NodeFS.constants.COPYFILE_FICLONE,
    ),
  );
  yield* inspect(dbPath, () => database.sync());
});

const removeCopy = Effect.fnUntraced(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Beside a No_COW database, so update backups can still clone the WAL together with it.
  yield* Effect.promise(() => markNoCopyOnWrite(path.dirname(dbPath)));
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

const hasWal = async (path: string) =>
  ((await NodeFSP.stat(`${path}-wal`).catch(() => null))?.size ?? 0) > 0;

/** SQLite writes the magic before it changes the database. Until then the journal starts with zeros. */
const hasHotJournal = async (path: string) => {
  const journal = await NodeFSP.open(`${path}-journal`).catch(() => null);
  if (journal === null) return false;
  try {
    const start = Buffer.alloc(JOURNAL_MAGIC.length);
    await journal.read(start, 0, start.length, 0);
    return start.equals(JOURNAL_MAGIC);
  } finally {
    await journal.close();
  }
};

const readHeader = (path: string, file: NodeFSP.FileHandle) =>
  inspect(path, async () => {
    const header = Buffer.alloc(SQLITE_HEADER_BYTES);
    await file.read(header, 0, header.length, 0);
    const pageSize = header.readUInt16BE(16);
    const bytes = header.readUInt32BE(28) * (pageSize === 1 ? 65_536 : pageSize);
    const { size } = await file.stat();
    // An interrupted fill leaves the file empty or shorter than its header says. So does a crash while
    // SQLite writes, but only that leaves a journal, which SQLite needs to recover the commits.
    const interruptedWrite = (await hasWal(path)) || (await hasHotJournal(path));
    const whole = size > 0 && (interruptedWrite || (bytes > 0 && bytes <= size));
    return { header, size, whole };
  });

/** For a process that cannot finish the rewrite: opening an emptied database would start a new one. */
export const refuseUnfinishedRewrite = Effect.fn("refuseUnfinishedRewrite")(function* (
  dbPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(copyPathOf(dbPath)))) return;
  if (!(yield* fs.exists(dbPath))) return yield* unfinished(dbPath)(undefined);
  const { whole } = yield* Effect.scoped(
    Effect.flatMap(openFile(dbPath, "r"), (file) => readHeader(dbPath, file)),
  );
  if (!whole) return yield* unfinished(dbPath)(undefined);
});

/**
 * For a process that owns the T3 home and is about to create the tables. It can have waited for the
 * lock of a server that emptied the database and was then killed, after the check above.
 */
export const refuseEmptiedDatabase = Effect.fn("refuseEmptiedDatabase")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(copyPathOf(dbPath))) return yield* unfinished(dbPath)(undefined);
});

/** Fills a database that an earlier start emptied. The copy stays until that has worked. */
export const finishEarlierRewrite = Effect.fn("finishEarlierRewrite")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const copyPath = copyPathOf(dbPath);
  if (!(yield* fs.exists(copyPath))) return;
  if (!(yield* fs.exists(dbPath))) {
    // Moved away, as T3 Code suggests for a damaged database. Its WAL can still have commits.
    const error = missingDatabaseError(dbPath);
    if (error) return yield* error;
    const { mode } = yield* fs.stat(copyPath);
    yield* fs.writeFile(dbPath, new Uint8Array(), { flag: "wx", mode: mode & 0o777 });
  }
  yield* Effect.gen(function* () {
    const database = yield* openFile(dbPath, "r+");
    let live = yield* readHeader(dbPath, database);
    if (!live.whole) {
      // Another process can recover the database between the checks for its size and its journal, so
      // SQLite decides. It cannot lock a partly filled file, but it can lock an empty one.
      const damaged = yield* Effect.scoped(lockDatabase(dbPath)).pipe(
        Effect.as(false),
        Effect.catchIf(isDamaged, () => Effect.succeed(true)),
      );
      if (damaged) yield* inspect(dbPath, () => database.truncate(0));
      const filled = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* lockDatabase(dbPath);
          live = yield* readHeader(dbPath, database);
          // SQLite accepts a file that lacks only a part of its last page.
          if (live.whole) return false;
          yield* fillDatabase(dbPath, database);
          return true;
        }),
      );
      if (filled) return yield* removeCopy(dbPath);
    }
    const copy = yield* Effect.flatMap(openFile(copyPath, "r"), (file) =>
      readHeader(copyPath, file),
    );
    if (live.size === copy.size && live.header.equals(copy.header)) {
      yield* inspect(dbPath, () => database.sync());
      return yield* removeCopy(dbPath);
    }
    // A version without this check starts a new database in an emptied file, and then the copy is
    // the only one with the user's data. Nothing deletes it under this name.
    const keptPath = `${dbPath}.before-rewrite-${yield* Clock.currentTimeMillis}`;
    yield* fs.rename(copyPath, keptPath);
    yield* Effect.logWarning(
      "The database changed after an unfinished rewrite, so the complete copy from before it was kept.",
      { keptPath },
    );
  }).pipe(
    Effect.scoped,
    Effect.uninterruptible,
    reportProgress,
    Effect.mapError(unfinished(dbPath)),
  );
});

/**
 * For the server, before anything else looks at the database. A trial leaves the work to the version
 * before the update: a rollback restores the unfinished database, which then still needs the copy.
 */
export const recoverUnfinishedRewrite = Effect.fn("recoverUnfinishedRewrite")(function* (
  dbPath: string,
) {
  yield* (yield* isUpdateTrial()) ? refuseUnfinishedRewrite(dbPath) : finishEarlierRewrite(dbPath);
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
    const partial = yield* openPartialFile(dbPath);
    const database = yield* openFile(dbPath, "r+");
    // Before anything is emptied, because filling needs it.
    yield* inspect(descriptorPath(database), (target) => NodeFSP.access(target));
    // Leaving WAL checkpoints it first, which can take minutes, so progress covers the lock too.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* lockDatabase(dbPath);
        yield* copyContents(dbPath, database, partial);
        yield* Effect.gen(function* () {
          yield* fs.rename(partialPath, copyPath);
          yield* syncPath(path.dirname(dbPath));
          yield* fillDatabase(dbPath, database).pipe(Effect.mapError(unfinished(dbPath)));
        }).pipe(Effect.uninterruptible);
      }),
    );
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Effect.ignore(fs.remove(partialPath, { force: true }))),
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
  yield* convert(dbPath);
});
