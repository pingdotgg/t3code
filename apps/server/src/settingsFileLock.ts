import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { lock } from "proper-lockfile";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";

export const SETTINGS_CONCURRENT_WRITE_ATTEMPTS = 5;

const SETTINGS_LOCK_RETRIES = 20;
const SETTINGS_LOCK_STALE_MS = 30_000;

const isLockedError = (cause: unknown) =>
  (cause as { readonly code?: unknown } | null)?.code === "ELOCKED";

export class SettingsFileLockBusyError extends Schema.TaggedError<SettingsFileLockBusyError>()(
  "SettingsFileLockBusyError",
  { settingsPath: Schema.String, attempts: Schema.Number },
) {
  override get message(): string {
    return `${this.settingsPath} is locked by another writer (gave up after ${this.attempts} attempts).`;
  }
}

export class SettingsFileLockError extends Schema.TaggedError<SettingsFileLockError>()(
  "SettingsFileLockError",
  { settingsPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not lock ${this.settingsPath}.`;
  }
}

/**
 * Serializes settings.json writers across server and CLI processes on the canonical
 * target directory, so symlinks to the same file share one lock.
 */
export const withSettingsFileLock = <A, E, R>(
  settingsPath: string,
  use: (lockTargetPath: string) => Effect.Effect<A, E, R>,
): Effect.Effect<
  A,
  E | SettingsFileLockBusyError | SettingsFileLockError,
  Exclude<R, Scope.Scope> | FileSystem.FileSystem | Path.Path
> =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const targetPath = yield* resolveSymlinkTarget(settingsPath).pipe(
        Effect.mapError((cause) => new SettingsFileLockError({ settingsPath, cause })),
      );
      const targetDirectory = path.dirname(targetPath);
      yield* fs
        .makeDirectory(targetDirectory, { recursive: true })
        .pipe(Effect.mapError((cause) => new SettingsFileLockError({ settingsPath, cause })));
      const canonicalDirectory = yield* fs
        .realPath(targetDirectory)
        .pipe(Effect.mapError((cause) => new SettingsFileLockError({ settingsPath, cause })));
      const lockTargetPath = path.join(canonicalDirectory, path.basename(targetPath));
      const lockfilePath = path.join(canonicalDirectory, `.${path.basename(targetPath)}.lock`);

      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            lock(lockTargetPath, {
              realpath: false,
              lockfilePath,
              stale: SETTINGS_LOCK_STALE_MS,
              retries: {
                retries: SETTINGS_LOCK_RETRIES,
                factor: 1.5,
                minTimeout: 20,
                maxTimeout: 200,
              },
              // Callers verify the file before rename to cover a lost lease; the default handler throws.
              onCompromised: () => {},
            }),
          catch: (cause) =>
            isLockedError(cause)
              ? new SettingsFileLockBusyError({
                  settingsPath,
                  attempts: SETTINGS_LOCK_RETRIES,
                })
              : new SettingsFileLockError({ settingsPath, cause }),
        }),
        (release) => Effect.promise(() => release().catch(() => undefined)),
      );

      return yield* use(lockTargetPath);
    }),
  );
