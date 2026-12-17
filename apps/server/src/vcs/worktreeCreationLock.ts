import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** One per server process, so a lock taken by an earlier process of this server is told apart. */
export const RunId = Context.Reference<string>("t3/vcs/worktreeCreationLock/RunId", {
  // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- A reference default is built synchronously, outside any Effect.
  defaultValue: () => globalThis.crypto.randomUUID(),
});

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
// Releases before the run id wrote only a creation id and released it in the same process, so
// such a lock names no owner. No current server takes one.
const UNOWNED_REASON = new RegExp(`^t3-create-${UUID}$`);
const OWNED_REASON = new RegExp(`^t3-create-(${UUID})-${UUID}$`);

const markerPath = Effect.fn("WorktreeCreationLock.markerPath")(function* (
  stateDir: string,
  reason: string,
) {
  return (yield* Path.Path).join(stateDir, "worktree-creations", reason);
});

/** The lock reason for one creation by this process. */
export const reason = Effect.fn("WorktreeCreationLock.reason")(function* (creationId: string) {
  return `t3-create-${yield* RunId}-${creationId}`;
});

/**
 * The marker in the state directory, which one live server owns at a time, is what later proves
 * the lock is this server's. Without it the lock is kept.
 */
export const record = Effect.fn("WorktreeCreationLock.record")(function* (
  stateDir: string,
  reason: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const marker = yield* markerPath(stateDir, reason);
  yield* fileSystem.makeDirectory(path.dirname(marker), { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFileString(marker, "")),
    Effect.catch((cause) => Effect.logWarning("could not record a worktree creation", { cause })),
  );
});

export const release = Effect.fn("WorktreeCreationLock.release")(function* (
  stateDir: string,
  reason: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem
    .remove(yield* markerPath(stateDir, reason), { force: true })
    .pipe(Effect.ignore);
});

/**
 * Whether the creation that took this lock can no longer be running: an earlier process of
 * this server took it. Another server's lock, or one of unknown origin, is not abandoned.
 */
export const isAbandoned = Effect.fn("WorktreeCreationLock.isAbandoned")(function* (
  stateDir: string,
  reason: string,
) {
  if (UNOWNED_REASON.test(reason)) return true;
  const runId = OWNED_REASON.exec(reason)?.[1];
  if (runId === undefined || runId === (yield* RunId)) return false;
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem
    .exists(yield* markerPath(stateDir, reason))
    .pipe(Effect.orElseSucceed(() => false));
});
