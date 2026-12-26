import { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import { parseGitfileTarget } from "../project/worktreeContainer.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

const INDEX_LIST_MAX_BYTES = 64 * 1024 * 1024;
const STATUS_CHECK_MAX_BYTES = 64 * 1024;
const STDERR_TAIL_CHARS = 2000;
const encodeFolders = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const CREATION_LOCK_REASON =
  /^t3-create-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// T3's worktrees stay locked: `git worktree prune` drops an unlocked worktree whose folder it
// cannot see, as from a sandbox that hides the other threads' folders. T3's own removal clears it.
export const KEPT_LOCK_REASON = "in use by a T3 Code thread";
// Kept in the worktree's Git admin folder while its files move out, naming where they go. It
// outlasts a killed server and leaves with the worktree.
export const REMOVAL_MARK = "t3-removing";
// Git's own removal and the checks that mirror it share one bound.
export const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60_000;

/**
 * git-annex replaces a linked worktree's `.git` file with a symlink to its admin
 * directory, so its symlinks into `.git/annex` resolve. Git then refuses to remove it.
 */
const annexedAdminDir = Effect.fn("WorktreeRemoval.annexedAdminDir")(
  function* (worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const adminDir = path.resolve(
      worktreePath,
      yield* fileSystem.readLink(path.join(worktreePath, ".git")),
    );
    const pointsBackTo = path.dirname(
      path.resolve(
        adminDir,
        (yield* fileSystem.readFileString(path.join(adminDir, "gitdir"))).trim(),
      ),
    );
    return (yield* fileSystem.realPath(pointsBackTo)) === (yield* fileSystem.realPath(worktreePath))
      ? Option.some(adminDir)
      : Option.none();
  },
  Effect.orElseSucceed(() => Option.none<string>()),
);

export const isLinkedWorktree = Effect.fn("WorktreeRemoval.isLinkedWorktree")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (
    (yield* fileSystem.stat(path.join(worktreePath, ".git"))).type === "File" ||
    Option.isSome(yield* annexedAdminDir(worktreePath))
  );
});

/** A linked worktree's folder under its repository's `.git/worktrees`, read without Git. */
export const linkedAdminDir = Effect.fn("WorktreeRemoval.linkedAdminDir")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(worktreePath, ".git")).pipe(
    Effect.map((contents) =>
      Option.map(Option.fromUndefinedOr(parseGitfileTarget(contents)), (target) =>
        path.resolve(worktreePath, target),
      ),
    ),
    Effect.catch(() => annexedAdminDir(worktreePath)),
  );
});

/**
 * Locks a worktree against `git worktree prune`. A lock someone else placed stays as it is;
 * `replacing` names the reason of the lock that covered the worktree's creation.
 */
export const keepWorktreeLocked = Effect.fn("WorktreeRemoval.keepWorktreeLocked")(function* (
  adminDir: string,
  replacing?: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockFile = path.join(adminDir, "locked");
  const mine =
    replacing !== undefined &&
    (yield* fileSystem.readFileString(lockFile).pipe(
      Effect.map((reason) => reason.trim() === replacing),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    ));
  yield* fileSystem
    .writeFileString(lockFile, `${KEPT_LOCK_REASON}\n`, { flag: mine ? "w" : "wx" })
    .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void));
});

/** `keepWorktreeLocked` for a checkout. False when it is not a linked worktree. */
export const keepCheckoutLocked = Effect.fn("WorktreeRemoval.keepCheckoutLocked")(function* (
  worktreePath: string,
  replacing?: string,
) {
  const adminDir = yield* linkedAdminDir(worktreePath);
  if (Option.isNone(adminDir)) return false;
  yield* keepWorktreeLocked(adminDir.value, replacing);
  return true;
});

/** Removes the lock T3 keeps on its worktrees, and no other. */
export const releaseKeptLock = Effect.fn("WorktreeRemoval.releaseKeptLock")(function* (
  adminDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockFile = path.join(adminDir, "locked");
  const reason = yield* fileSystem
    .readFileString(lockFile)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
  if (reason?.trim() !== KEPT_LOCK_REASON) return false;
  yield* fileSystem.remove(lockFile, { force: true });
  return true;
});

/**
 * `releaseKeptLock` for a checkout that is gone, whose `.git` file can no longer name its
 * registration. Git's refusal quotes the reason, but a reason someone else wrote can contain
 * T3's: only the lock file of the registration for this path decides.
 */
export const releaseMissingCheckoutLock = Effect.fn("WorktreeRemoval.releaseMissingCheckoutLock")(
  function* (commonDir: string, worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // The folder is gone, so only its parent resolves.
    const located = (folder: string) =>
      fileSystem.realPath(path.dirname(folder)).pipe(
        Effect.map((parent) => path.join(parent, path.basename(folder))),
        Effect.orElseSucceed(() => path.resolve(folder)),
      );
    const target = yield* located(worktreePath);
    const registrations = path.join(commonDir, "worktrees");
    for (const name of yield* fileSystem.readDirectory(registrations)) {
      const adminDir = path.join(registrations, name);
      const gitdir = yield* fileSystem
        .readFileString(path.join(adminDir, "gitdir"))
        .pipe(Effect.option);
      if (
        Option.isSome(gitdir) &&
        (yield* located(path.dirname(path.resolve(adminDir, gitdir.value.trim())))) === target
      )
        return yield* releaseKeptLock(adminDir);
    }
    return false;
  },
  Effect.orElseSucceed(() => false),
);

/** `releaseKeptLock` for a checkout. */
export const releaseCheckoutLock = Effect.fn("WorktreeRemoval.releaseCheckoutLock")(function* (
  worktreePath: string,
) {
  const adminDir = yield* linkedAdminDir(worktreePath);
  if (Option.isSome(adminDir)) yield* releaseKeptLock(adminDir.value);
});

/** Whether everything in `from` is now in `to`. What `to` already has is newer, so it stays. */
const putBack = Effect.fnUntraced(function* (
  from: string,
  to: string,
): Effect.fn.Return<boolean, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let emptied = true;
  for (const { name, type } of yield* fileSystem.readDirectoryEntries(from)) {
    const source = path.join(from, name);
    const target = path.join(to, name);
    const existing = yield* fileSystem.lstat(target).pipe(
      Effect.map((info) => info.type),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
    );
    if (existing === null) yield* fileSystem.rename(source, target);
    else if (type !== "Directory" || existing !== "Directory" || !(yield* putBack(source, target)))
      emptied = false;
  }
  if (emptied) yield* fileSystem.remove(from, { recursive: true });
  return emptied;
});

/**
 * Puts back the files of a removal that was killed while it moved them (see
 * `worktreeContentsWorker.ts`). Hold the worktree's workspace lease: a running removal has the
 * same mark. The worker finishes one folder before the next, so only the folders on one path are
 * split and every other one returns in a single rename.
 */
export const undoStoppedRemoval = Effect.fn("WorktreeRemoval.undoStoppedRemoval")(function* (
  worktreePath: string,
  adminDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mark = path.join(adminDir, REMOVAL_MARK);
  const aside = yield* fileSystem
    .readFileString(mark)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
  if (aside === null) return;
  const root = yield* fileSystem.realPath(worktreePath);
  // A mark cut short while it was written names no such folder, and nothing had moved yet.
  if (
    path.isAbsolute(aside) &&
    path.basename(aside).startsWith(`${path.basename(root)}.removing-`) &&
    (yield* fileSystem.exists(aside))
  ) {
    yield* Effect.logWarning("undoing a stopped worktree removal", { worktreePath, aside });
    if (!(yield* putBack(aside, root)))
      yield* Effect.logWarning("kept files a stopped worktree removal moved and that exist again", {
        worktreePath,
        aside,
      });
  }
  yield* fileSystem.remove(mark, { force: true });
});

/**
 * Removing a worktree with `node_modules` in the server process would stall its other file I/O
 * for minutes. A child process removes the folders instead, or leaves them as they were and
 * returns why (see `worktreeContentsWorker.ts`).
 */
const runRemovalWorker = Effect.fn("WorktreeRemoval.runRemovalWorker")(function* (
  args: ReadonlyArray<string>,
  stdin?: string,
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);
  const child = yield* spawner.spawn(
    ChildProcess.make(
      yield* HostProcess.ExecutablePath,
      [...((yield* HostProcess.IsExecutable) ? [] : [entry]), ...args],
      {
        env: { ...(yield* HostProcess.Environment), ELECTRON_RUN_AS_NODE: "1" },
        stdin:
          stdin === undefined
            ? "ignore"
            : { stream: Stream.encodeText(Stream.make(stdin)), endOnDone: true },
        stdout: "ignore",
        stderr: "pipe",
      },
    ),
  );
  const [stderr, exitCode] = yield* Effect.all(
    [child.stderr.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: 2 },
  );
  return exitCode === 0
    ? undefined
    : stderr.trim().slice(-STDERR_TAIL_CHARS) || `exited with code ${exitCode}`;
}, Effect.scoped);

export class RebuildableFoldersRemovalError extends Schema.TaggedError<RebuildableFoldersRemovalError>()(
  "RebuildableFoldersRemovalError",
  { worktreePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not delete installed packages and build output";
  }
}

/** Deletes folders inside a worktree that stays (see `removeRebuildableFolders`). */
export const removeWorktreeRebuildableFolders = Effect.fn(
  "WorktreeRemoval.removeRebuildableFolders",
)(function* (worktreePath: string, folders: ReadonlyArray<string>) {
  const failed = (cause: unknown) => new RebuildableFoldersRemovalError({ worktreePath, cause });
  const failure = yield* runRemovalWorker(
    ["__remove-rebuildable-folders"],
    yield* encodeFolders(folders).pipe(Effect.orDie),
  ).pipe(
    Effect.mapError(failed),
    // Synchronous spawn throws arrive as defects.
    Effect.catchDefect((cause) => Effect.fail(failed(cause))),
  );
  if (failure !== undefined) return yield* failed(failure);
});

/**
 * Git drops a worktree's metadata even when it fails to delete the folder partway, leaving a
 * folder no repository lists; Git for Windows before 2.54 also follows NTFS junctions. So mirror
 * Git's removal checks, remove the folder whole or not at all, without following junctions, and
 * only then let Git remove the metadata.
 */
export const removeLinkedWorktree = Effect.fn("WorktreeRemoval.removeLinkedWorktree")(function* <
  A,
  E,
  R,
>(input: {
  readonly operation: string;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly force: boolean;
  readonly allowUntracked?: boolean;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly run: (args: ReadonlyArray<string>, cwd: string) => Effect.Effect<A, E, R>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Deleting through a symlink would only unlink the alias and leave the checkout.
  const worktreePath = yield* fileSystem
    .realPath(input.worktreePath)
    .pipe(Effect.orElseSucceed(() => input.worktreePath));
  const gitFile = path.join(worktreePath, ".git");
  // Git's own refusals, worded the way it prints them.
  const refuse = (message: string, cause?: unknown) =>
    new GitCommandError({
      operation: input.operation,
      command: "git worktree remove",
      cwd: input.cwd,
      detail: `fatal: ${message}`,
      ...(cause === undefined ? {} : { cause }),
    });
  const annexed = yield* annexedAdminDir(worktreePath);
  if (Option.isSome(annexed)) {
    const adminDir = annexed.value;
    const writeGitFile = fileSystem.writeFileString(gitFile, `gitdir: ${adminDir}\n`);
    // A kept worktree's annexed files resolve only through the symlink; a gitdir
    // file is the fallback when it cannot be recreated.
    yield* Effect.addFinalizer(() =>
      fileSystem.exists(worktreePath).pipe(
        Effect.flatMap((kept) =>
          kept
            ? fileSystem.remove(gitFile, { force: true }).pipe(
                Effect.andThen(fileSystem.symlink(adminDir, gitFile)),
                Effect.catch(() => writeGitFile),
              )
            : Effect.void,
        ),
        Effect.ignore,
      ),
    );
    yield* fileSystem.remove(gitFile).pipe(
      Effect.andThen(writeGitFile),
      Effect.mapError((cause) => refuse(`failed to replace '${gitFile}'`, cause)),
    );
  }
  const linked = yield* fileSystem.stat(gitFile).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
  if (!linked) {
    return yield* input.run(
      [
        // Git's own check honors status.showUntrackedFiles=no and would delete untracked files.
        "-c",
        "status.showUntrackedFiles=normal",
        "worktree",
        "remove",
        ...(input.force ? ["--force"] : []),
        "--",
        worktreePath,
      ],
      input.cwd,
    );
  }

  const gitOutput = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
    input
      .execute({
        operation: input.operation,
        cwd,
        args,
        maxOutputBytes: INDEX_LIST_MAX_BYTES,
        timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
        ...(env === undefined ? {} : { env }),
      })
      .pipe(Effect.map((result) => result.stdout));
  // Windows paths ignore case. Elsewhere two repositories' paths can differ only in case,
  // so the files themselves are compared.
  const samePath = (yield* HostProcess.isWindows)
    ? (left: string, right: string) =>
        Effect.all([fileSystem.realPath(left), fileSystem.realPath(right)]).pipe(
          Effect.map(([a, b]) => a.toLowerCase() === b.toLowerCase()),
          Effect.orElseSucceed(() => false),
        )
    : (left: string, right: string) =>
        Effect.all([fileSystem.stat(left), fileSystem.stat(right)]).pipe(
          Effect.map(
            ([a, b]) =>
              a.dev === b.dev &&
              Option.isSome(a.ino) &&
              a.ino.value === Option.getOrUndefined(b.ino),
          ),
          Effect.orElseSucceed(() => false),
        );

  // A registered worktree of this repository: its `.git` file names an admin
  // directory under the common `worktrees/`, whose `gitdir` points back.
  const notAWorktree = refuse(`'${worktreePath}' is not a working tree`);
  const adminDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--absolute-git-dir"]).pipe(
      Effect.mapError(() => notAWorktree),
    )).replace(/\n$/, ""),
  );
  // `safe.bareRepository=explicit` refuses to discover a bare repository from its own folder,
  // so the common directory comes from the worktree, and `cwd` only has to be or discover it.
  const commonDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--git-common-dir"])).replace(/\n$/, ""),
  );
  if (!(yield* samePath(input.cwd, commonDir))) {
    const cwdCommonDir = path.resolve(
      input.cwd,
      (yield* gitOutput(input.cwd, ["rev-parse", "--git-common-dir"])).replace(/\n$/, ""),
    );
    if (!(yield* samePath(cwdCommonDir, commonDir))) return yield* notAWorktree;
  }
  const pointsBack = yield* fileSystem.readFileString(path.join(adminDir, "gitdir")).pipe(
    // Folders, not `.git` files: a hard-linked copy of the checkout shares its `.git` file.
    Effect.flatMap((gitdir) => {
      const backlink = path.resolve(adminDir, gitdir.trim());
      return path.basename(backlink) === ".git"
        ? samePath(path.dirname(backlink), worktreePath)
        : Effect.succeed(false);
    }),
    Effect.orElseSucceed(() => false),
  );
  if (!pointsBack || !(yield* samePath(path.dirname(adminDir), path.join(commonDir, "worktrees"))))
    return yield* notAWorktree;
  // Git counts the file's existence as a lock. T3 passes at most one
  // `--force`, which never removes a locked worktree. Anything but a
  // confirmed absence refuses.
  const lockFile = path.join(adminDir, "locked");
  const locked = yield* fileSystem.stat(lockFile).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(false)
        : Effect.fail(refuse(`cannot inspect the lock of '${worktreePath}'`, error)),
    ),
  );
  const reason = locked
    ? (yield* fileSystem.readFileString(lockFile).pipe(Effect.option)).pipe(
        Option.map((text) => text.trim()),
        Option.getOrElse(() => ""),
      )
    : "";
  if (locked && reason !== KEPT_LOCK_REASON) {
    // Storage cleanup reports only the first line. The reason alone cannot prove the lock is stale.
    if (CREATION_LOCK_REASON.test(reason)) {
      return yield* refuse(
        `cannot remove a locked working tree (${reason}). If T3 worktree creation was interrupted, confirm this is still your lock and that Git and all hooks have stopped. Save any local work, run 'git worktree unlock -- .' from the worktree root, then retry cleanup.`,
      );
    }
    return yield* refuse(
      reason === ""
        ? "cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"
        : `cannot remove a locked working tree, lock reason: ${reason}\nuse 'remove -f -f' to override or unlock first`,
    );
  }
  // Moving the rest aside as well would leave the first removal's files behind for good.
  yield* undoStoppedRemoval(worktreePath, adminDir).pipe(
    Effect.mapError((cause) =>
      refuse(`failed to undo an earlier removal of '${worktreePath}'`, cause),
    ),
  );
  if (!input.force) {
    // Bound like Git's own check, so `core.worktree` can't point it elsewhere.
    const boundEnv = { GIT_DIR: gitFile, GIT_WORK_TREE: worktreePath };
    const submodules = refuse("working trees containing submodules cannot be moved or removed");
    // An unreadable path counts as present, so a doubt refuses.
    const present = (target: string) =>
      fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
    if (yield* present(path.join(adminDir, "modules"))) return yield* submodules;
    const index = yield* gitOutput(worktreePath, ["ls-files", "--stage", "-z"], boundEnv);
    for (const entry of index.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const submodule = entry.slice(entry.indexOf("\t") + 1);
      if (yield* present(path.join(worktreePath, submodule, ".git"))) return yield* submodules;
    }
    const status = yield* input.execute({
      operation: input.operation,
      cwd: worktreePath,
      args: [
        "status",
        "--porcelain",
        // Leave untracked files for the removal worker so a refusal or rollback keeps them.
        input.allowUntracked ? "--untracked-files=no" : "--untracked-files=normal",
        "--ignore-submodules=none",
      ],
      maxOutputBytes: STATUS_CHECK_MAX_BYTES,
      appendTruncationMarker: true,
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
      env: boundEnv,
    });
    if (status.stdout !== "" || status.stdoutTruncated)
      return yield* refuse(
        `'${worktreePath}' contains modified or untracked files, use --force to delete it`,
      );
  }

  const failedToDelete = (cause: unknown) => refuse(`failed to delete '${worktreePath}'`, cause);
  const folderFailure = yield* runRemovalWorker([
    "__remove-worktree-contents",
    worktreePath,
    path.join(adminDir, REMOVAL_MARK),
    String(process.pid),
  ]).pipe(
    Effect.mapError(failedToDelete),
    // Synchronous spawn throws (such as E2BIG) arrive as defects.
    Effect.catchDefect((cause) => Effect.fail(failedToDelete(cause))),
  );
  if (folderFailure !== undefined) return yield* failedToDelete(folderFailure);
  if (locked)
    yield* fileSystem.remove(lockFile, { force: true }).pipe(Effect.mapError(failedToDelete));
  // The folder is gone, so Git only drops the worktree's metadata. The caller's `cwd` may
  // have been inside it; the common Git directory survives, and is named explicitly
  // because `safe.bareRepository=explicit` refuses to discover it.
  return yield* input.run(
    [
      `--git-dir=${commonDir}`,
      "worktree",
      "remove",
      ...(input.force ? ["--force"] : []),
      "--",
      worktreePath,
    ],
    commonDir,
  );
}, Effect.scoped);
