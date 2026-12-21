// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's FileSystem has no non-recursive rmdir.
import * as NodeFSP from "node:fs/promises";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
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
const ATOMIC_WRITE_TEMP_FILE = "contents.tmp";
const STALE_ATOMIC_WRITE_DIRECTORY_MS = 60 * 60 * 1000;
const activeTempDirectories = new Set<string>();
const activeSweepDirectories = new Set<string>();

const canonicalizeDirectory = (fs: FileSystem.FileSystem, path: Path.Path, directory: string) =>
  fs.realPath(directory).pipe(Effect.orElseSucceed(() => path.resolve(directory)));

// Removes abandoned atomic-write temp folders idle past the threshold so active writes survive.
export const sweepStaleAtomicWriteDirectories = Effect.fn(
  "atomicWrite.sweepStaleAtomicWriteDirectories",
)(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const activeRoot = yield* canonicalizeDirectory(fs, path, directory);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const acquired = yield* Effect.acquireRelease(
        Effect.sync(() => {
          if (activeSweepDirectories.has(activeRoot)) return false;
          activeSweepDirectories.add(activeRoot);
          return true;
        }),
        (held) =>
          Effect.sync(() => {
            if (held) activeSweepDirectories.delete(activeRoot);
          }),
      );
      if (!acquired) return { deleted: 0 };

      const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_ATOMIC_WRITE_DIRECTORY_MS;
      let deleted = 0;
      for (const name of yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))) {
        if (!name.startsWith(ATOMIC_WRITE_TEMP_PREFIX)) continue;
        const tempPath = path.join(directory, name);
        const activeKey = path.join(activeRoot, name);
        if (activeTempDirectories.has(activeKey)) continue;
        const removed = yield* Effect.gen(function* () {
          const info = yield* fs.lstat(tempPath);
          const dirMtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
          if (info.type !== "Directory" || dirMtimeMs === undefined || dirMtimeMs > staleBeforeMs) {
            return false;
          }
          const entries = yield* fs.readDirectory(tempPath);
          if (
            entries.length > 1 ||
            (entries.length === 1 && entries[0] !== ATOMIC_WRITE_TEMP_FILE)
          ) {
            return false;
          }
          if (entries.length === 1) {
            const payloadPath = path.join(tempPath, ATOMIC_WRITE_TEMP_FILE);
            const payloadInfo = yield* fs.lstat(payloadPath);
            const payloadMtimeMs = Option.getOrUndefined(payloadInfo.mtime)?.getTime();
            if (
              payloadInfo.type !== "File" ||
              payloadMtimeMs === undefined ||
              payloadMtimeMs > staleBeforeMs
            ) {
              return false;
            }
            if (activeTempDirectories.has(activeKey)) return false;
            yield* fs.remove(payloadPath);
          }
          if (activeTempDirectories.has(activeKey)) return false;
          yield* Effect.tryPromise({
            try: () => NodeFSP.rmdir(tempPath),
            catch: (cause) =>
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "remove",
                pathOrDescriptor: tempPath,
                cause,
              }),
          });
          return true;
        }).pipe(Effect.orElseSucceed(() => false));
        if (removed) deleted += 1;
      }
      return { deleted };
    }),
  );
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
      const inputPath = path.resolve(input.filePath);
      const targetPath = yield* resolveSymlinkTarget(inputPath);
      const targetDirectory = path.dirname(targetPath);

      yield* fs.makeDirectory(targetDirectory, { recursive: true });
      const activeRoot = yield* canonicalizeDirectory(fs, path, targetDirectory);
      // Only sweep input.filePath's own directory so symlink destinations outside managed storage stay untouched.
      if (targetDirectory === path.dirname(inputPath)) {
        // Registered before acquireRelease so LIFO runs this sweep after our temp folder is gone.
        yield* Effect.addFinalizer((exit) =>
          Exit.isSuccess(exit)
            ? sweepStaleAtomicWriteDirectories(targetDirectory).pipe(Effect.asVoid)
            : Effect.void,
        );
      }
      // Cleanup failure must not fail a write that already landed.
      const tempDirectory = yield* Effect.acquireRelease(
        fs
          .makeTempDirectory({
            directory: targetDirectory,
            prefix: ATOMIC_WRITE_TEMP_PREFIX,
          })
          .pipe(
            Effect.tap((directory) =>
              Effect.sync(() => {
                activeTempDirectories.add(path.join(activeRoot, path.basename(directory)));
              }),
            ),
          ),
        (directory) =>
          fs.remove(directory, { recursive: true }).pipe(
            Effect.ignore({ log: true }),
            Effect.ensuring(
              Effect.sync(() => {
                activeTempDirectories.delete(path.join(activeRoot, path.basename(directory)));
              }),
            ),
          ),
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
