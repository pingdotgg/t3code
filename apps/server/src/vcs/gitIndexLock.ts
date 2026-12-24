// oxlint-disable effecttsgo/node-builtin-import -- Telling a lock from its replacement needs a full-width file id.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

class GitIndexLockReleaseError extends Schema.TaggedError<GitIndexLockReleaseError>()(
  "GitIndexLockReleaseError",
  { lockPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not remove the Git index lock ${this.lockPath}.`;
  }
}

const errorCode = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;

const lockIdentity = async (lockPath: string) => {
  const { dev, ino, birthtimeNs } = await NodeFS.promises.stat(lockPath, { bigint: true });
  return `${dev}:${ino}:${birthtimeNs}`;
};

/**
 * Removes an index lock the caller holds. Windows refuses while another program, such as a virus
 * scanner, has the file open, and a lock left behind blocks every later Git write, so retry for
 * about three seconds. Untraced: runs inside the span of the operation that took the lock.
 */
export const releaseIndexLock = Effect.fnUntraced(function* (lockPath: string) {
  // Read only after a failed removal, so that an ordinary release costs nothing extra.
  let identity: string | undefined;
  yield* Effect.tryPromise({
    try: async () => {
      // Someone may have cleared our lock during the wait, and Git may have taken its own.
      if (identity !== undefined && (await lockIdentity(lockPath)) !== identity) return;
      try {
        await NodeFS.promises.rm(lockPath, { force: true });
      } catch (cause) {
        identity ??= await lockIdentity(lockPath);
        throw cause;
      }
    },
    catch: (cause) => new GitIndexLockReleaseError({ lockPath, cause }),
  }).pipe(
    Effect.retry({
      times: 6,
      while: ({ cause }) => ["EPERM", "EBUSY", "EACCES"].includes(errorCode(cause) ?? ""),
      schedule: Schedule.exponential("50 millis"),
    }),
    Effect.catchTags({
      GitIndexLockReleaseError: (error) =>
        errorCode(error.cause) === "ENOENT" ? Effect.void : Effect.logWarning(error),
    }),
  );
});
