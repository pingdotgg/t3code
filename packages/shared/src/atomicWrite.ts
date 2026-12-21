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

export const ATOMIC_WRITE_TEMP_PREFIX = "t3-write-";

// A killed process never runs the temp folder's finalizer. Folders idle this long belong to no
// live write, so the first write to each folder per process removes them.
const ABANDONED_TEMP_DIRECTORY_IDLE_MS = 60 * 60 * 1000;
const TEMP_FILE_NAME = "contents.tmp";
// mkdtemp appends exactly six of these, so user folders sharing the prefix never match.
const TEMP_DIRECTORY_NAME = /^t3-write-[A-Za-z0-9]{6}$/;
const sweptDirectories = new Set<string>();

// Symlinked targets can sit in user folders: remove only our own file, then the folder non-recursively.
const removeAbandonedTempDirectory = Effect.fn("atomicWrite.removeAbandonedTempDirectory")(
  function* (tempPath: string, staleBeforeMs: number) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const info = yield* fs.lstat(tempPath);
    const modifiedMs = Option.getOrUndefined(info.mtime)?.getTime();
    if (info.type !== "Directory" || modifiedMs === undefined || modifiedMs > staleBeforeMs) return;
    const entries = yield* fs.readDirectory(tempPath);
    if (entries.some((entry) => entry !== TEMP_FILE_NAME)) return;
    if (entries.length > 0) yield* fs.remove(path.join(tempPath, TEMP_FILE_NAME));
    yield* fs.remove(tempPath);
  },
  (effect) => Effect.ignore(effect),
);

// Idle time is measured against our own new temp folder so both mtimes come from one filesystem clock.
const removeAbandonedTempDirectories = Effect.fn("atomicWrite.removeAbandonedTempDirectories")(
  function* (directory: string, ownTempDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ownMtime = Option.getOrUndefined((yield* fs.stat(ownTempDirectory)).mtime);
    if (ownMtime === undefined) return;
    const staleBeforeMs = ownMtime.getTime() - ABANDONED_TEMP_DIRECTORY_IDLE_MS;
    for (const name of yield* fs.readDirectory(directory)) {
      const tempPath = path.join(directory, name);
      if (!TEMP_DIRECTORY_NAME.test(name) || tempPath === ownTempDirectory) continue;
      yield* removeAbandonedTempDirectory(tempPath, staleBeforeMs);
    }
  },
);

// Saves keep the replaced file's mode and create new files owner-only; chmod, since the umask narrows an open mode.
const replacedMode = (fs: FileSystem.FileSystem, targetPath: string) =>
  fs.stat(targetPath).pipe(
    Effect.map((info) => info.mode & 0o777),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(0o600),
    ),
  );

/** Resolves symlink targets before renaming so writes preserve the link. Iterable contents stream in bounded batches. */
export const writeFileStringAtomically = (input: {
  readonly filePath: string;
  readonly contents: string | Iterable<string>;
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
      if (!sweptDirectories.has(targetDirectory)) {
        sweptDirectories.add(targetDirectory);
        yield* removeAbandonedTempDirectories(targetDirectory, tempDirectory).pipe(Effect.ignore);
      }
      const tempPath = path.join(tempDirectory, TEMP_FILE_NAME);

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
    }),
  );
