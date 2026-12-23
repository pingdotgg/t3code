import { GitCommandError } from "@t3tools/contracts/git";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isProcessAlive } from "../serverRuntimeState.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { WORKSPACE_GIT_HARDENED_CONFIG_ARGS } from "./VcsProcess.ts";

// Followed by the id of the server that made it, so a crashed server's are recognized.
const FOLDER_NAME = /^\.t3-early-(\d+)-/;
const UNUSED_MS = 5 * 60 * 1000;
// Updating more files than this takes longer than checking out a new worktree.
const MAX_CHANGED_FILES = 5_000;
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
const NULL_OID = "0".repeat(40);

// A restarted container can give the server the process id of the one that crashed.
const madeHere = new Set<string>();

interface EarlyWorktree {
  readonly path: string;
  readonly commit: string;
  readonly checkedOut: Deferred.Deferred<void, GitCommandError>;
  requestedAt: number;
  fiber?: Fiber.Fiber<void>;
}

/**
 * Checks out a new thread's worktree while its first message is being typed, so sending does not
 * wait for Git to write the files. At most one per repository, detached and in a temporary folder;
 * `take` gives it its folder and branch, and an unused one is deleted.
 */
export const makeEarlyWorktrees = Effect.fn("EarlyWorktrees.make")(function* (input: {
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const byRepository = new Map<string, EarlyWorktree>();

  const git = (cwd: string, args: ReadonlyArray<string>, timeoutMs: number | null = 60_000) =>
    input
      .execute({
        operation: "GitVcsDriver.earlyWorktree",
        cwd,
        // A file system monitor would watch, and on Windows hold open, a folder about to move.
        args: [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, ...args],
        timeoutMs,
        appendTruncationMarker: true,
      })
      .pipe(Effect.map((result) => result.stdout.trim()));

  /** Only for folders made here: asks the repository a folder belongs to, then deletes it. */
  const discard = (folder: string) =>
    git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).pipe(
      // Twice forced: a locked worktree refuses a single one.
      Effect.flatMap((repository) =>
        git(repository, ["worktree", "remove", "-f", "-f", "--", folder], null),
      ),
      Effect.ignore,
      Effect.andThen(fileSystem.remove(folder, { recursive: true, force: true })),
      Effect.ignore({ log: true }),
      Effect.uninterruptible,
    );

  /** Deletes what servers that are gone left in a worktrees folder. */
  const discardAbandoned = (parent: string) =>
    fileSystem.readDirectory(parent).pipe(
      Effect.flatMap((names) =>
        Effect.forEach(
          names.filter((name) => {
            const server = FOLDER_NAME.exec(name)?.[1];
            if (server === undefined || madeHere.has(name)) return false;
            return Number(server) === process.pid || !isProcessAlive(Number(server));
          }),
          (name) => discard(path.join(parent, name)),
          { discard: true },
        ),
      ),
      Effect.ignore,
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
    // `take` needs this command, which Git 2.36 added.
    yield* git(request.cwd, [...NO_HOOKS, "hook", "run", "--ignore-missing", "push-to-checkout"]);
    const commit = yield* git(request.cwd, [
      "rev-parse",
      "--verify",
      `${request.refName}^{commit}`,
    ]);
    const name = `.t3-early-${process.pid}-${yield* random.uuidV4()}`;
    const existing = byRepository.get(request.repository);
    if (existing) {
      existing.requestedAt = requestedAt;
      return;
    }
    const early: EarlyWorktree = {
      path: path.join(request.parent, name),
      commit,
      checkedOut: Deferred.makeUnsafe(),
      requestedAt,
    };
    byRepository.set(request.repository, early);
    madeHere.add(name);
    early.fiber = yield* Effect.gen(function* () {
      yield* git(
        request.cwd,
        [
          // `take` runs the post-checkout hook, once the worktree is a thread's.
          ...NO_HOOKS,
          "-c",
          `checkout.workers=${request.checkoutWorkers}`,
          "worktree",
          "add",
          "--detach",
          "--",
          early.path,
          commit,
        ],
        null,
      ).pipe(Effect.asVoid, Deferred.into(early.checkedOut));
      // Git re-reads every file stamped in the index's own second, so rewrite the index after it.
      // Not interrupted: stopping Git midway can leave its lock.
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
          return discard(early.path);
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  /** Deletes the ones nothing has used yet. */
  const clear = Effect.suspend(() =>
    Fiber.interruptAll([...byRepository.values()].flatMap(({ fiber }) => fiber ?? [])),
  );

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
    if (!early) return false;
    byRepository.delete(request.repository);
    const { worktreePath } = request;
    const ref = `refs/heads/${request.branch}`;
    let folder = early.path;
    let commit = early.commit;
    const taken = yield* Effect.gen(function* () {
      commit = yield* git(request.cwd, ["rev-parse", "--verify", `${ref}^{commit}`]);
      if (commit !== early.commit) {
        const changed = (yield* git(request.cwd, [
          "diff-tree",
          "-r",
          "--name-only",
          early.commit,
          commit,
        ])).split("\n");
        // Attributes also decide how files that did not change are written.
        if (
          changed.length > MAX_CHANGED_FILES ||
          changed.some((file) => /(?:^|\/)\.gitattributes"?$/.test(file))
        ) {
          return false;
        }
      }
      yield* Deferred.await(early.checkedOut);
      if (early.fiber) yield* Fiber.interrupt(early.fiber);
      if (yield* fileSystem.exists(worktreePath)) return false;
      yield* fileSystem.makeDirectory(path.dirname(worktreePath), { recursive: true });
      yield* git(request.cwd, ["worktree", "move", "--", folder, worktreePath]).pipe(
        Effect.andThen(
          // Git moves into a folder that appeared meanwhile, which is not ours to delete.
          fileSystem.exists(path.join(worktreePath, path.basename(early.path))),
        ),
        Effect.tap((nested) =>
          Effect.sync(() => {
            folder = nested ? path.join(worktreePath, path.basename(early.path)) : worktreePath;
          }),
        ),
        Effect.uninterruptible,
      );
      if (folder !== worktreePath) return false;
      if (request.lockReason) {
        yield* git(request.cwd, [
          "worktree",
          "lock",
          "--reason",
          request.lockReason,
          "--",
          worktreePath,
        ]);
      }
      // `git checkout` would examine every file; these two touch only what changed.
      if (commit !== early.commit) {
        yield* git(worktreePath, ["read-tree", "-m", "-u", early.commit, commit], null);
      }
      yield* git(worktreePath, ["symbolic-ref", "HEAD", ref]);
      return true;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logInfo("could not use the early worktree; creating it now", { cause }).pipe(
          Effect.as(false),
        ),
      ),
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit) && exit.value) return Effect.void;
        const cleanup = Effect.uninterruptible(
          Effect.andThen(early.fiber ? Fiber.interrupt(early.fiber) : Effect.void, discard(folder)),
        );
        // Still in its own folder, it is not in the way of the worktree created instead.
        return folder === worktreePath ? cleanup : Effect.forkIn(cleanup, scope);
      }),
    );
    // As with `git worktree add`, a failing hook is an error that keeps the worktree.
    if (taken) {
      yield* git(
        worktreePath,
        ["hook", "run", "--ignore-missing", "post-checkout", "--", NULL_OID, commit, "1"],
        null,
      );
    }
    return taken;
  });

  return { prepare, take, clear, discardAbandoned };
});
