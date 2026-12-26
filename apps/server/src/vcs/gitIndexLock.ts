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

export const indexLockIdentity = ({ dev, ino, birthtimeNs }: NodeFS.BigIntStats) =>
  `${dev}:${ino}:${birthtimeNs}`;

// Windows refuses to delete a file another program, such as a virus scanner, has open, and a lock
// left behind blocks every later Git write. A caller whose own removal failed passes the identity
// it read while holding the lock, since Git may have taken a new one. Untraced: the operation that
// took the lock has the span.
export const releaseIndexLock = Effect.fnUntraced(function* (lockPath: string, held?: string) {
  let identity = held;
  yield* Effect.tryPromise({
    try: async () => {
      const current = indexLockIdentity(await NodeFS.promises.stat(lockPath, { bigint: true }));
      identity ??= current;
      if (current === identity) await NodeFS.promises.rm(lockPath, { force: true });
    },
    catch: (cause) => new GitIndexLockReleaseError({ lockPath, cause }),
  }).pipe(
    Effect.retry({
      times: 6,
      // Without an identity, a later attempt could remove another Git command's lock.
      while: ({ cause }) =>
        identity !== undefined && ["EPERM", "EBUSY", "EACCES"].includes(errorCode(cause) ?? ""),
      schedule: Schedule.exponential("50 millis"),
    }),
    Effect.catchTags({
      GitIndexLockReleaseError: (error) =>
        errorCode(error.cause) === "ENOENT" ? Effect.void : Effect.logWarning(error),
    }),
  );
});
