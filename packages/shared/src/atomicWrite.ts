import * as Effect from "effect/Effect";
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

// Saves keep the replaced file's mode and create new files owner-only; chmod, since the umask narrows an open mode.
const replacedMode = (fs: FileSystem.FileSystem, targetPath: string) =>
  fs.stat(targetPath).pipe(
    Effect.map((info) => info.mode & 0o777),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(0o600),
    ),
  );

const isUnsupportedSync = (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EINVAL" || code === "ENOTSUP" || code === "ENOSYS";
};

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
          prefix: "t3-write-",
        }),
        (directory) => fs.remove(directory, { recursive: true }).pipe(Effect.ignore({ log: true })),
      );
      // The umask can strip the owner write or search access the temp file needs. Chmod only
      // then: a chmod by a non-member of an inherited setgid group drops the group, and the
      // save then fails rather than publish the file under the wrong group.
      if (platform !== "win32") {
        const directoryMode = (yield* fs.stat(tempDirectory)).mode & 0o7777;
        if ((directoryMode & 0o300) !== 0o300) {
          yield* fs.chmod(tempDirectory, directoryMode | 0o700);
          if (directoryMode & 0o2000 && !((yield* fs.stat(tempDirectory)).mode & 0o2000)) {
            return yield* PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "writeFileStringAtomically",
              pathOrDescriptor: targetDirectory,
              description: "Restoring owner access cleared the directory's setgid group.",
            });
          }
        }
      }
      const tempPath = path.join(tempDirectory, "contents.tmp");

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
        // Persists the rename. A directory without read access cannot be opened to sync, and
        // replacing in one needs only write and search access, so that save stands.
        return yield* fs.open(targetDirectory, { flag: "r" }).pipe(
          Effect.flatMap((directory) => directory.sync),
          Effect.scoped,
          Effect.catchIf(
            (error) => error.reason._tag === "PermissionDenied" || isUnsupportedSync(error),
            (error) => Effect.logWarning(error),
          ),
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
