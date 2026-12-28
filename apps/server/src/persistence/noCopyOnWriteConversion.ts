// oxlint-disable effecttsgo/node-builtin-import -- Effect has no statfs or positioned write, and the lock must be a native SQLite handle.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";

import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { isUpdateTrial } from "../cloud/serviceLauncherClient.ts";
import { isNoCopyOnWrite, markNoCopyOnWrite, onBtrfs, setNoCopyOnWrite } from "../noCopyOnWrite.ts";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import { checkDatabaseFile } from "./Migrations.ts";

class NoCopyOnWriteConversionError extends Schema.TaggedError<NoCopyOnWriteConversionError>()(
  "NoCopyOnWriteConversionError",
  {
    step: Schema.Literals(["find space for", "open", "mark", "lock", "copy", "replace"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not ${this.step} the database file at ${this.path}.`;
  }
}

// Fragmentation hardly matters below this size.
const MIN_DATABASE_BYTES = 64 * 1024 ** 2;
const FREE_SPACE_MARGIN_BYTES = 1024 ** 3;
const COPY_CHUNK_BYTES = 4 * 1024 ** 2;
const STEP = { current: 1, total: 1, long: true };
// Without SQLite's magic string every statement on the file fails with SQLITE_NOTADB.
const REPLACED_FILE_HEADER = Buffer.alloc(100, "T3 Code replaced this database file. ");

/** Written by a running server, so a start pays for the conversion's checks only when it is due. */
export const pendingPathOf = (dbPath: string) => `${dbPath}.no-cow-pending`;
/** A No_COW file stays one, so later starts skip the check and its lsattr process. */
const donePathOf = (dbPath: string) => `${dbPath}.no-cow-done`;
export const copyPathOf = (dbPath: string) => `${dbPath}.no-cow-copy`;

const conversionState = (dbPath: string) =>
  Effect.promise(async (): Promise<"due" | "done" | "skipped"> => {
    // The copy is made, marked and measured in the folder of the file, which a symlink hides.
    // A replaced file would leave its other hard links on the old contents.
    const info = await NodeFSP.lstat(dbPath).catch(() => undefined);
    if (!info?.isFile() || info.nlink !== 1 || info.size < MIN_DATABASE_BYTES) return "skipped";
    if (!(await onBtrfs(dbPath))) return "skipped";
    return (await isNoCopyOnWrite(dbPath)) ? "done" : "due";
  });

const attempt = <A>(
  step: NoCopyOnWriteConversionError["step"],
  path: string,
  evaluate: (signal: AbortSignal) => Promise<A>,
) =>
  Effect.tryPromise({
    try: evaluate,
    catch: (cause) => new NoCopyOnWriteConversionError({ step, path, cause }),
  });

const openFile = (path: string, flags: string) =>
  Effect.acquireRelease(
    attempt("open", path, () => NodeFSP.open(path, flags, 0o600)),
    (file) => Effect.promise(() => file.close()),
  );

/** Holds the database exclusively, outside WAL. Refuses while another connection is in use. */
const lockDatabase = (dbPath: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const database = new NodeSqlite.DatabaseSync(dbPath, { timeout: 0 });
        const expectNoWal = (pragma: string) => {
          const mode = database.prepare(pragma).get()?.journal_mode;
          if (mode !== "delete") throw new Error(`journal_mode is ${String(mode)}.`);
        };
        try {
          // Leaving WAL checkpoints it and fails while any other connection is open.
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
      catch: (cause) => new NoCopyOnWriteConversionError({ step: "lock", path: dbPath, cause }),
    }),
    (database) => Effect.sync(() => database.close()),
  );

// This process does the copying: a child process could outlive it and keep the disk busy.
const copyContents = (dbPath: string, source: NodeFSP.FileHandle, target: NodeFSP.FileHandle) =>
  attempt("copy", dbPath, async (signal) => {
    const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    for (let position = 0; ;) {
      signal.throwIfAborted();
      const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      for (let written = 0; written < bytesRead;) {
        const { bytesWritten } = await target.write(
          buffer,
          written,
          bytesRead - written,
          position + written,
        );
        written += bytesWritten;
      }
      position += bytesRead;
    }
    await target.sync();
  });

/**
 * Btrfs sets No_COW only on empty files, and a start that found the database emptied would begin a
 * new one. So the path always names a complete database: a synced copy is renamed over it.
 */
export const replaceWithNoCopyOnWriteCopy = Effect.fn("NoCopyOnWriteConversion.replace")(function* (
  dbPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(dbPath);
  const copyPath = copyPathOf(dbPath);
  // Read-only and first: the lock below checkpoints the WAL, which must not happen to a database
  // from a newer build that this start then refuses to open.
  yield* checkDatabaseFile(dbPath);
  yield* fs.remove(copyPath, { force: true });
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(copyPath, { force: true })));
  const info = yield* attempt("open", dbPath, () => NodeFSP.stat(dbPath));
  const { bavail, bsize } = yield* attempt("find space for", copyPath, () =>
    NodeFSP.statfs(directory),
  );
  // The original can be compressed, but btrfs never compresses a No_COW file.
  if (bavail * bsize < info.size + FREE_SPACE_MARGIN_BYTES) {
    return yield* new NoCopyOnWriteConversionError({ step: "find space for", path: copyPath });
  }
  // Closing any descriptor of the database drops this process's SQLite lock on it, so this one
  // opens before the lock and closes after it. SQLite "locks" a file it cannot write without a
  // lock; opening such a file fails here instead.
  const original = yield* openFile(dbPath, "r+");
  if ((yield* attempt("open", dbPath, () => original.stat())).nlink !== 1) {
    return yield* new NoCopyOnWriteConversionError({
      step: "replace",
      path: dbPath,
      cause: new Error("The file has other hard links."),
    });
  }
  const copy = yield* openFile(copyPath, "wx");
  yield* attempt("mark", copyPath, async () => {
    await copy.chmod(info.mode & 0o777);
    await setNoCopyOnWrite(copyPath, true);
    if ((await onBtrfs(copyPath)) && !(await isNoCopyOnWrite(copyPath))) {
      throw new Error("chattr +C had no effect.");
    }
  });
  yield* lockDatabase(dbPath);
  yield* copyContents(dbPath, original, copy);
  yield* attempt("replace", dbPath, async () => {
    await NodeFSP.rename(copyPath, dbPath);
    const folder = await NodeFSP.open(directory, "r");
    await folder.sync().finally(() => folder.close());
    // A connection opened before the rename would use the old file beside the new file's WAL.
    // One that has used it makes the lock fail; this stops one that has not. Only after the
    // sync: a crash must not leave the path on the old file without its header. Never while the
    // old file has a name: a hard link made since the check would lose its database.
    if ((await original.stat()).nlink === 0) {
      await original.write(REPLACED_FILE_HEADER, 0, REPLACED_FILE_HEADER.length, 0);
    }
    // New WAL files then match the database, so an update's backup can still clone both.
    await markNoCopyOnWrite(directory);
  }).pipe(Effect.uninterruptible);
}, Effect.scoped);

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
 * Run while owning the T3 home, before anything opens the database. Never fails: when the
 * conversion cannot run, the original stays in use and the next start tries again.
 */
export const convertPendingNoCopyOnWrite = Effect.fn("NoCopyOnWriteConversion.convertPending")(
  function* (dbPath: string) {
    if ((yield* HostProcess.Platform) !== "linux") return;
    const fs = yield* FileSystem.FileSystem;
    const pendingPath = pendingPathOf(dbPath);
    if (!(yield* fs.exists(pendingPath))) return;
    // The trial's backup keeps the old blocks in use, and a rollback could not clone it back.
    if (yield* isUpdateTrial()) return;
    if ((yield* conversionState(dbPath)) === "due") {
      yield* reportProgress(replaceWithNoCopyOnWriteCopy(dbPath));
      yield* fs.writeFileString(donePathOf(dbPath), "");
    } else {
      // A start that was killed during its copy can be followed by one that no longer converts.
      yield* fs.remove(copyPathOf(dbPath), { force: true });
    }
    yield* fs.remove(pendingPath, { force: true });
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
 * fragmenting. Finding that out takes a statfs and an lsattr process, so it runs beside a started
 * server and leaves a note for the next start instead of delaying this one.
 */
export const noteNoCopyOnWriteConversion = Effect.fn("NoCopyOnWriteConversion.note")(
  function* (dbPath: string) {
    if ((yield* HostProcess.Platform) !== "linux") return;
    const fs = yield* FileSystem.FileSystem;
    if (yield* fs.exists(donePathOf(dbPath))) return;
    const state = yield* conversionState(dbPath);
    if (state === "due") yield* fs.writeFileString(pendingPathOf(dbPath), "");
    if (state === "done") yield* fs.writeFileString(donePathOf(dbPath), "");
  },
  Effect.ignore({ log: true }),
);
