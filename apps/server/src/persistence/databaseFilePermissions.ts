import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const restrictFile = Effect.fn("Persistence.restrictFile")(function* (
  fs: FileSystem.FileSystem,
  path: string,
) {
  const info = yield* fs.stat(path);
  if (info.type !== "File" || (info.mode & 0o077) === 0) return;
  yield* fs.chmod(path, info.mode & 0o700);
});

/** Strips group/other bits on the database and WAL/SHM sidecars while keeping owner bits (e.g. 0400). */
export const restrictDatabaseFilePermissions = Effect.fn(
  "Persistence.restrictDatabaseFilePermissions",
)(function* (fs: FileSystem.FileSystem, dbPath: string) {
  if (dbPath === ":memory:") return;
  // SQLite keeps -wal and -shm beside the resolved file, not beside a symlink to it.
  const resolvedPath = yield* fs.realPath(dbPath);
  yield* restrictFile(fs, resolvedPath);
  // Sidecars can disappear when the last connection closes.
  for (const suffix of ["-wal", "-shm"]) {
    yield* restrictFile(fs, `${resolvedPath}${suffix}`).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.void,
      ),
    );
  }
});

/**
 * Pre-creates a missing database with mode 0600 so SQLite derives private modes for its
 * `-wal` and `-shm` sidecars.
 */
export const ensurePrivateDatabaseFiles = Effect.fn("Persistence.ensurePrivateDatabaseFiles")(
  function* (fs: FileSystem.FileSystem, dbPath: string) {
    if (dbPath === ":memory:") return;
    // Skip opening an existing file to avoid releasing POSIX locks held on it.
    if (!(yield* fs.exists(dbPath))) {
      yield* Effect.scoped(fs.open(dbPath, { flag: "wx", mode: 0o600 })).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
      );
    }
    yield* restrictDatabaseFilePermissions(fs, dbPath);
  },
);
