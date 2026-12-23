import { GitCommandError } from "@t3tools/contracts/git";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as GitVcsDriver from "./GitVcsDriver.ts";

const FOLDER_PREFIX = ".t3-early-";
const UNUSED_MS = 5 * 60 * 1000;
// Only a crash leaves a folder this old behind.
const ABANDONED_MS = 60 * 60 * 1000;
// Updating more files than this takes longer than checking out a new worktree.
const MAX_CHANGED_FILES = 5_000;
const NULL_OID = "0".repeat(40);

interface EarlyWorktree {
  readonly path: string;
  readonly commit: Deferred.Deferred<string, GitCommandError>;
  requestedAt: number;
  fiber?: Fiber.Fiber<void>;
}

/**
 * Checks out a new thread's worktree while its first message is being typed, so sending does not
 * wait for Git to write the files. At most one per repository, detached and in a temporary folder
 * beside the final one; `take` gives it its folder and branch, and an unused one is deleted.
 */
export const makeEarlyWorktrees = Effect.fn("EarlyWorktrees.make")(function* (input: {
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const byRepository = new Map<string, EarlyWorktree>();

  const git = (cwd: string, args: ReadonlyArray<string>) =>
    input
      .execute({ operation: "GitVcsDriver.earlyWorktree", cwd, args, timeoutMs: null })
      .pipe(Effect.map((result) => result.stdout.trim()));

  const discard = (cwd: string, folder: string) =>
    // Twice forced: a locked worktree refuses a single one.
    git(cwd, ["worktree", "remove", "-f", "-f", "--", folder]).pipe(
      Effect.ignore,
      Effect.andThen(fileSystem.remove(folder, { recursive: true, force: true })),
      Effect.ignore,
    );

  const discardAbandoned = Effect.fn("EarlyWorktrees.discardAbandoned")(
    function* (cwd: string, parent: string) {
      const now = yield* Clock.currentTimeMillis;
      for (const name of yield* fileSystem.readDirectory(parent)) {
        if (!name.startsWith(FOLDER_PREFIX)) continue;
        const folder = path.join(parent, name);
        const { mtime } = yield* fileSystem.stat(folder);
        if (mtime._tag === "Some" && now - mtime.value.getTime() > ABANDONED_MS) {
          yield* discard(cwd, folder);
        }
      }
    },
    (effect) => Effect.ignore(effect),
  );

  /** Starts the checkout in the background, or keeps the one already there for longer. */
  const prepare = Effect.fn("EarlyWorktrees.prepare")(function* (request: {
    readonly repository: string;
    readonly cwd: string;
    readonly parent: string;
    readonly refName: string;
    readonly checkoutWorkers: string;
  }) {
    const requestedAt = yield* Clock.currentTimeMillis;
    const existing = byRepository.get(request.repository);
    if (existing) {
      existing.requestedAt = requestedAt;
      return;
    }
    const early: EarlyWorktree = {
      path: path.join(request.parent, `${FOLDER_PREFIX}${yield* random.uuidV4()}`),
      commit: Deferred.makeUnsafe(),
      requestedAt,
    };
    byRepository.set(request.repository, early);
    early.fiber = yield* Effect.gen(function* () {
      yield* discardAbandoned(request.cwd, request.parent);
      yield* git(request.cwd, [
        // `take` runs the post-checkout hook, once the worktree is a thread's.
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        `checkout.workers=${request.checkoutWorkers}`,
        "worktree",
        "add",
        "--detach",
        "--",
        early.path,
        request.refName,
      ]).pipe(Effect.andThen(git(early.path, ["rev-parse", "HEAD"])), Deferred.into(early.commit));
      // Git re-reads every file stamped in the index's own second, so rewrite the index after it.
      // Finished before `take` goes on: stopping Git midway can leave its lock.
      yield* Effect.sleep("1100 millis");
      yield* Effect.uninterruptible(
        git(early.path, ["update-index", "-q", "--refresh", "--force-write-index"]),
      );
      let left = UNUSED_MS;
      while (left > 0) {
        yield* Effect.sleep(left);
        left = early.requestedAt + UNUSED_MS - (yield* Clock.currentTimeMillis);
      }
    }).pipe(
      Effect.ignore({ log: "Debug" }),
      Effect.ensuring(
        // `take` removes the entry first, and then owns the folder.
        Effect.suspend(() => {
          if (byRepository.get(request.repository) !== early) return Effect.void;
          byRepository.delete(request.repository);
          return discard(request.cwd, early.path);
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  /**
   * Turns the repository's early worktree into `worktreePath` on `branch`, updating only files that
   * differ between their commits. False leaves nothing behind, and the caller creates it itself.
   */
  const take = Effect.fn("EarlyWorktrees.take")(function* (request: {
    readonly repository: string;
    readonly cwd: string;
    readonly worktreePath: string;
    readonly branch: string;
    readonly lockReason: string | undefined;
  }) {
    const early = byRepository.get(request.repository);
    // Git would move into a folder that is already there, and this must never delete one.
    if (
      !early ||
      (yield* fileSystem.exists(request.worktreePath).pipe(Effect.orElseSucceed(() => true)))
    )
      return false;
    byRepository.delete(request.repository);
    let folder = early.path;
    const stop = Effect.suspend(() => (early.fiber ? Fiber.interrupt(early.fiber) : Effect.void));
    const ref = `refs/heads/${request.branch}`;
    return yield* Effect.gen(function* () {
      const from = yield* Deferred.await(early.commit);
      const to = yield* git(request.cwd, ["rev-parse", "--verify", `${ref}^{commit}`]);
      if (from !== to) {
        const changed = yield* git(request.cwd, ["diff-tree", "-r", "--name-only", from, to]);
        if (changed.split("\n").length > MAX_CHANGED_FILES) return false;
      }
      yield* stop;
      yield* fileSystem.makeDirectory(path.dirname(request.worktreePath), { recursive: true });
      yield* git(request.cwd, ["worktree", "move", "--", folder, request.worktreePath]).pipe(
        Effect.tap(() => Effect.sync(() => (folder = request.worktreePath))),
        Effect.uninterruptible,
      );
      if (request.lockReason) {
        yield* git(request.cwd, [
          "worktree",
          "lock",
          "--reason",
          request.lockReason,
          "--",
          request.worktreePath,
        ]);
      }
      // `git checkout` would examine every file; these two touch only what changed.
      if (from !== to) yield* git(request.worktreePath, ["read-tree", "-m", "-u", from, to]);
      yield* git(request.worktreePath, ["symbolic-ref", "HEAD", ref]);
      yield* git(request.worktreePath, [
        "hook",
        "run",
        "--ignore-missing",
        "post-checkout",
        "--",
        NULL_OID,
        to,
        "1",
      ]);
      return true;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logInfo("could not use the early worktree; creating it now", { cause }).pipe(
          Effect.as(false),
        ),
      ),
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit) && exit.value) return Effect.void;
        const cleanup = stop.pipe(Effect.andThen(discard(request.cwd, folder)));
        // Still in its own folder, it is not in the way of the worktree created instead.
        return folder === early.path ? Effect.forkIn(cleanup, scope) : cleanup;
      }),
    );
  });

  return { prepare, take };
});
