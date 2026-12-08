import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

const DATABASE_FILE_SUFFIXES = ["", "-wal", "-shm"] as const;

/** Strips group/other bits on the database and WAL/SHM sidecars while keeping owner bits (e.g. 0400). */
export const restrictDatabaseFilePermissions = Effect.fn(
  "Persistence.restrictDatabaseFilePermissions",
)(function* (fs: FileSystem.FileSystem, dbPath: string) {
  if (dbPath === ":memory:") return;
  // SQLite keeps -wal and -shm beside the resolved file, not beside a symlink to it.
  const resolvedPath = yield* fs.realPath(dbPath).pipe(Effect.orElseSucceed(() => dbPath));
  for (const suffix of DATABASE_FILE_SUFFIXES) {
    const candidate = `${resolvedPath}${suffix}`;
    const info = yield* fs.stat(candidate).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") continue;
    if ((info.value.mode & 0o077) === 0) continue;
    yield* fs.chmod(candidate, info.value.mode & 0o700).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.void,
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not restrict database file permissions.", {
          path: candidate,
          cause,
        }),
      ),
    );
  }
});

/**
 * Ensures the main SQLite file exists with mode 0600 before opening (following dangling symlinks
 * the same way SQLite does) so SQLite creates its `-wal` and `-shm` sidecars owner-only too.
 */
export const ensurePrivateDatabaseFiles = Effect.fn("Persistence.ensurePrivateDatabaseFiles")(
  function* (fs: FileSystem.FileSystem, dbPath: string) {
    if (dbPath === ":memory:") return;
    // Skip open when the target already exists (avoiding POSIX lock release on existing fds);
    // `exists` follows symlinks so a dangling symlink still pre-creates its target with 0600.
    if (!(yield* fs.exists(dbPath).pipe(Effect.orElseSucceed(() => false)))) {
      yield* Effect.scoped(fs.open(dbPath, { flag: "a", mode: 0o600 })).pipe(
        Effect.asVoid,
        Effect.catch((cause) =>
          Effect.logWarning("Could not pre-create private database file.", { path: dbPath, cause }),
        ),
      );
    }
    yield* restrictDatabaseFilePermissions(fs, dbPath);
  },
);
