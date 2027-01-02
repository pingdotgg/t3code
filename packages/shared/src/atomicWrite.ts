import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";

/** Windows open-file locks block renames; the same codes can mean permanent denial, so bound retries. */
export const isWindowsRenameLock = (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
};

// Bound denial delays to about two seconds because settings saves hold their write lock.
const LOCKED_RENAME_RETRIES = 20;
const LOCKED_RENAME_RETRY_DELAY = "100 millis";
const CHUNK_WRITE_LENGTH = 1 << 20;

const ATOMIC_WRITE_TEMP_PREFIX = "t3-write-";
const ATOMIC_WRITE_TEMP_FILE = "contents.tmp";
const STALE_TEMP_DIRECTORY_MS = 60 * 60 * 1000;

/** Removes temp folders a killed write left behind. The idle hour spares live writes, also from other processes. */
export const sweepStaleAtomicWriteDirectories = Effect.fn(
  "atomicWrite.sweepStaleAtomicWriteDirectories",
)(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_TEMP_DIRECTORY_MS;
  const isStale = (target: string, type: FileSystem.File.Type) =>
    fs.lstat(target).pipe(
      Effect.map((info) => {
        const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
        return info.type === type && mtimeMs !== undefined && mtimeMs <= staleBeforeMs;
      }),
    );
  let deleted = 0;
  for (const name of yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))) {
    if (!name.startsWith(ATOMIC_WRITE_TEMP_PREFIX)) continue;
    const tempDirectory = path.join(directory, name);
    yield* Effect.gen(function* () {
      if (!(yield* isStale(tempDirectory, "Directory"))) return;
      // Anything besides our own payload means the folder belongs to someone else.
      const entries = yield* fs.readDirectory(tempDirectory);
      for (const entry of entries) {
        if (entry !== ATOMIC_WRITE_TEMP_FILE) return;
        if (!(yield* isStale(path.join(tempDirectory, entry), "File"))) return;
      }
      // Not recursive, so a file that arrived since the check keeps its folder.
      for (const entry of entries) yield* fs.remove(path.join(tempDirectory, entry));
      yield* fs.remove(tempDirectory);
      deleted += 1;
    }).pipe(Effect.ignore);
  }
  return { deleted };
});

// Saves keep the replaced file's mode and create new files owner-only; chmod, since the umask narrows an open mode.
const replacedMode = (fs: FileSystem.FileSystem, targetPath: string) =>
  fs.stat(targetPath).pipe(
    Effect.map((info) => info.mode & 0o777),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(0o600),
    ),
  );

/** Replaces a file on Windows, waiting briefly while another process has it open. */
export const renameWhenUnlocked = Effect.fn("atomicWrite.renameWhenUnlocked")(function* (
  tempPath: string,
  targetPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  // Stop retrying if another save changes the target; read-only targets also return permanent EPERM.
  const targetVersion = fs.stat(targetPath).pipe(
    Effect.map((info) => ({
      id: `${Option.getOrUndefined(info.ino)}:${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}`,
      readOnly: (info.mode & 0o200) === 0,
    })),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed({ id: "missing", readOnly: false }),
    ),
    Effect.option,
  );
  const before = yield* targetVersion;
  const firstAttempt = yield* Effect.result(fs.rename(tempPath, targetPath));
  if (Result.isSuccess(firstAttempt)) return;
  const lockError = firstAttempt.failure;
  if (!isWindowsRenameLock(lockError) || Option.isNone(before) || before.value.readOnly) {
    return yield* lockError;
  }
  for (let retry = 0; retry < LOCKED_RENAME_RETRIES; retry += 1) {
    yield* Effect.sleep(LOCKED_RENAME_RETRY_DELAY);
    const current = yield* targetVersion;
    if (Option.isNone(current) || current.value.id !== before.value.id) break;
    const attempt = yield* Effect.result(fs.rename(tempPath, targetPath));
    if (Result.isSuccess(attempt)) return;
    if (!isWindowsRenameLock(attempt.failure)) return yield* attempt.failure;
  }
  return yield* lockError;
});

/** Resolves symlink targets before renaming so writes preserve the link. Iterable contents stream in bounded batches. */
export const writeFileStringAtomically = <E = never, R = never>(input: {
  readonly filePath: string;
  readonly contents: string | Iterable<string>;
  /** Runs once the new contents are on disk; a failure leaves the target untouched. */
  readonly beforeRename?: Effect.Effect<void, E, R>;
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const targetPath = yield* resolveSymlinkTarget(input.filePath);
      const targetDirectory = path.dirname(targetPath);

      yield* fs.makeDirectory(targetDirectory, { recursive: true });
      // Cleanup failure must not fail a write that already landed.
      const tempDirectory = yield* Effect.acquireRelease(
        fs.makeTempDirectory({
          directory: targetDirectory,
          prefix: ATOMIC_WRITE_TEMP_PREFIX,
        }),
        (directory) => fs.remove(directory, { recursive: true }).pipe(Effect.ignore({ log: true })),
      );
      const tempPath = path.join(tempDirectory, ATOMIC_WRITE_TEMP_FILE);

      // One write-only handle: a reopen fails when the umask or the chmod drops access.
      // Without the sync, a crash soon after the rename can leave the target empty.
      // Closed before the rename, which Windows refuses for open files.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(tempPath, { flag: "w" });
          const encoder = new TextEncoder();
          const contents = input.contents;
          if (typeof contents === "string") {
            yield* file.writeAll(encoder.encode(contents));
          } else {
            let batch: string[] = [];
            let batchLength = 0;
            for (const chunk of contents) {
              batch.push(chunk);
              batchLength += chunk.length;
              if (batchLength < CHUNK_WRITE_LENGTH) continue;
              yield* file.writeAll(encoder.encode(batch.join("")));
              batch = [];
              batchLength = 0;
            }
            if (batchLength > 0) yield* file.writeAll(encoder.encode(batch.join("")));
          }
          if (platform !== "win32") {
            yield* fs.chmod(tempPath, yield* replacedMode(fs, targetPath));
          }
          yield* file.sync;
        }),
      );
      if (input.beforeRename !== undefined) yield* input.beforeRename;
      if (platform !== "win32") {
        yield* fs.rename(tempPath, targetPath);
        // Persists the rename. The file has already been replaced, so a failure here must not
        // report the write as failed: callers undo their other changes when a write fails.
        return yield* fs.open(targetDirectory, { flag: "r" }).pipe(
          Effect.flatMap((directory) => directory.sync),
          Effect.scoped,
          Effect.catch((error) => Effect.logWarning(error)),
        );
      }

      yield* renameWhenUnlocked(tempPath, targetPath);
    }),
  );
