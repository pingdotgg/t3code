import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { isProcessAlive } from "../serverRuntimeState.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { WORKSPACE_GIT_HARDENED_CONFIG_ARGS } from "./VcsProcess.ts";

const madeHere = new Set<string>();
const folderName = (record: string) => `.t3-early-${record}`;
const UNUSED_MS = 5 * 60 * 1000;
// Updating more files than this takes longer than checking out a new worktree.
const MAX_CHANGED_FILES = 5_000;
// Settings that decide which files a checkout writes, and how.
const CHECKOUT_CONFIG = "^(core|filter)\\.";
const SPARSE_CHECKOUT = /(?:^|\0)core\.sparsecheckout(?:\0|\n(?!false\0))/;
const NULL_OID = "0".repeat(40);

class EarlyWorktreeError extends Schema.TaggedError<EarlyWorktreeError>()(
  "EarlyWorktreeError",
  {},
) {
  override get message(): string {
    return "The early worktree was not checked out.";
  }
}

interface EarlyWorktree {
  readonly cwd: string;
  readonly path: string;
  /** Names the folder until it is deleted or a thread's, for the next server after a crash. */
  readonly record: string;
  readonly settings: string;
  readonly commit: string;
  readonly checkedOut: Deferred.Deferred<void, EarlyWorktreeError>;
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
  readonly recordsDir: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const byRepository = new Map<string, EarlyWorktree>();

  const runGit = (cwd: string, args: ReadonlyArray<string>, timeoutMs: number | null) =>
    input
      .execute({
        operation: "GitVcsDriver.earlyWorktree",
        cwd,
        // A file system monitor would watch, and on Windows hold open, a folder about to move.
        args: [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, ...args],
        timeoutMs,
        appendTruncationMarker: true,
      })
      .pipe(Effect.map((result) => result.stdout));
  const git = (cwd: string, args: ReadonlyArray<string>, timeoutMs: number | null = 60_000) =>
    runGit(cwd, args, timeoutMs).pipe(
      Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
    );

  /** Null for a sparse checkout, which a new worktree copies from the one it is made in. */
  const readSettings = Effect.fn("EarlyWorktrees.readSettings")(function* (
    cwd: string,
    repository: string,
  ) {
    const config = yield* git(cwd, ["config", "--null", "--get-regexp", CHECKOUT_CONFIG]);
    if (SPARSE_CHECKOUT.test(config)) return null;
    const attributes = yield* fileSystem
      .readFileString(path.join(repository, "info", "attributes"))
      .pipe(Effect.orElseSucceed(() => ""));
    return `${config}\0${attributes}`;
  });

  const discard = (repository: string, folder: string, record: string) =>
    // Twice forced: a locked worktree refuses a single one.
    git(
      repository,
      [`--git-dir=${repository}`, "worktree", "remove", "-f", "-f", "--", folder],
      null,
    ).pipe(
      Effect.ignore,
      Effect.andThen(fileSystem.remove(folder, { recursive: true, force: true })),
      Effect.andThen(fileSystem.remove(record, { force: true })),
      Effect.ignore({ log: true }),
      Effect.uninterruptible,
    );

  /** Deletes what a server that crashed left behind. */
  const discardAbandoned = fileSystem.readDirectory(input.recordsDir).pipe(
    Effect.flatMap((names) =>
      Effect.forEach(
        names.filter((name) => {
          // A restarted container can give this server the id of the one that crashed.
          const server = Number(name.split("-")[0]);
          return !madeHere.has(name) && (server === process.pid || !isProcessAlive(server));
        }),
        (name) => {
          const record = path.join(input.recordsDir, name);
          return fileSystem.readFileString(record).pipe(
            Effect.flatMap((contents) => {
              const [repository, folder] = contents.split("\0");
              // A damaged record could name any folder.
              return repository && folder && path.basename(folder) === folderName(name)
                ? discard(repository, folder, record)
                : fileSystem.remove(record);
            }),
            Effect.ignore,
          );
        },
        { discard: true },
      ),
    ),
    Effect.ignore,
  );

  /** Keeps the repository's early worktree for longer, if there is one. */
  const extend = Effect.fn("EarlyWorktrees.extend")(function* (repository: string) {
    const requestedAt = yield* Clock.currentTimeMillis;
    const early = byRepository.get(repository);
    if (early) early.requestedAt = requestedAt;
    return early !== undefined;
  });

  /** Starts the checkout in the background. */
  const prepare = Effect.fn("EarlyWorktrees.prepare")(function* (request: {
    readonly repository: string;
    readonly cwd: string;
    readonly parent: string;
    readonly refName: string;
    readonly checkoutWorkers: string;
  }) {
    // `take` needs `git hook run`, which Git 2.36 added.
    const { exitCode } = yield* input.execute({
      operation: "GitVcsDriver.earlyWorktree",
      cwd: request.cwd,
      args: ["hook", "-h"],
      allowNonZeroExit: true,
    });
    const settings = yield* readSettings(request.cwd, request.repository);
    if (exitCode !== 129 || settings === null) return;
    const commit = (yield* git(request.cwd, [
      "rev-parse",
      "--verify",
      `${request.refName}^{commit}`,
    ])).trim();
    const name = `${process.pid}-${yield* random.uuidV4()}`;
    const early: EarlyWorktree = {
      cwd: request.cwd,
      path: path.join(request.parent, folderName(name)),
      record: path.join(input.recordsDir, name),
      settings,
      commit,
      checkedOut: Deferred.makeUnsafe(),
      requestedAt: yield* Clock.currentTimeMillis,
    };
    if (byRepository.has(request.repository)) return;
    byRepository.set(request.repository, early);
    madeHere.add(name);
    early.fiber = yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(input.recordsDir, { recursive: true });
      yield* fileSystem.writeFileString(early.record, `${request.repository}\0${early.path}`);
      // Without hooks: `take` runs post-checkout, once the worktree is a thread's.
      yield* git(
        request.cwd,
        [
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
      ).pipe(Effect.andThen(Deferred.succeed(early.checkedOut, undefined)));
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
      // Does nothing once checked out; otherwise a waiting `take` would never go on.
      Effect.ensuring(Deferred.fail(early.checkedOut, new EarlyWorktreeError())),
      Effect.ensuring(
        // `take` removes the entry first, and then owns the folder.
        Effect.suspend(() => {
          if (byRepository.get(request.repository) !== early) return Effect.void;
          byRepository.delete(request.repository);
          return discard(request.repository, early.path, early.record);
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
    // Another checkout of the repository can have its own settings.
    if (early?.cwd !== request.cwd) return false;
    byRepository.delete(request.repository);
    const { worktreePath } = request;
    const ref = `refs/heads/${request.branch}`;
    let folder = early.path;
    let commit = early.commit;
    const taken = yield* Effect.gen(function* () {
      if ((yield* readSettings(request.cwd, request.repository)) !== early.settings) return false;
      commit = (yield* git(request.cwd, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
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
          Effect.andThen(
            early.fiber ? Fiber.interrupt(early.fiber) : Effect.void,
            discard(request.repository, folder, early.record),
          ),
        );
        // Still in its own folder, it is not in the way of the worktree created instead.
        return folder === worktreePath ? cleanup : Effect.forkIn(cleanup, scope);
      }),
    );
    // As with `git worktree add`, a failing hook is an error that keeps the worktree.
    if (taken) {
      yield* fileSystem.remove(early.record, { force: true }).pipe(Effect.ignore);
      yield* runGit(
        worktreePath,
        ["hook", "run", "--ignore-missing", "post-checkout", "--", NULL_OID, commit, "1"],
        null,
      );
    }
    return taken;
  });

  return { extend, prepare, take, clear, discardAbandoned };
});
