import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import * as ProcessRunner from "../processRunner.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { explicitBareRepositoryEnv, unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

export const parseGitfileTarget = (contents: string): string | undefined => {
  const prefix = "gitdir: ";
  if (!contents.startsWith(prefix)) return undefined;
  const target = contents.slice(prefix.length).replace(/[\r\n]+$/u, "");
  return target === "" ? undefined : target;
};

/** A checkout threads of a moved project work in. */
export interface MovedCheckout {
  /** Where the checkout's repository was before the move. */
  readonly repositoryPath: string;
  readonly worktreePath: string;
  /** For each thread recorded at this checkout, the ref prefixes of its checkpoints. */
  readonly threads: ReadonlyArray<ReadonlyArray<string>>;
}

const splitNul = (stdout: string) => stdout.split("\0").filter((entry) => entry !== "");

/**
 * Whether a folder only holds a repository's metadata and worktrees: its `.git` file points at
 * metadata inside it, a linked worktree lives inside it, and either the repository is bare or it
 * has commits but no index. A checkout whose tracked files are all deleted keeps its index, and a
 * fresh one has no commit. Anything this cannot establish answers false.
 */
export const makeIsWorktreeContainer = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const env = {
    ...unsetInheritedRepositoryEnv(process.env, platform),
    ...explicitBareRepositoryEnv(process.env, platform),
  };

  const realPath = (target: string) => fileSystem.realPath(target).pipe(Effect.option);
  const isInside = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  return Effect.fn("ProjectService.isWorktreeContainer")(function* (workspaceRoot: string) {
    // A `.git` directory is an ordinary checkout, so only a gitfile costs any Git process.
    const gitfileTarget = yield* fileSystem.readFileString(path.join(workspaceRoot, ".git")).pipe(
      Effect.map(parseGitfileTarget),
      Effect.orElseSucceed(() => undefined),
    );
    if (gitfileTarget === undefined) return false;
    const root = yield* realPath(workspaceRoot);
    const gitDir = yield* realPath(path.resolve(workspaceRoot, gitfileTarget));
    if (root._tag === "None" || gitDir._tag === "None") return false;
    if (!isInside(root.value, gitDir.value)) return false;

    const git = (args: ReadonlyArray<string>) =>
      processRunner
        .run({
          command: "git",
          args: ["-C", workspaceRoot, ...args],
          env,
          timeoutBehavior: "timedOutResult",
        })
        .pipe(
          Effect.map((result) => (result.code === 0 && !result.timedOut ? result.stdout : null)),
          Effect.orElseSucceed(() => null),
        );

    // Initializing Git in a bare container clears core.bare, so it is refused while still bare.
    const isBare = yield* git(["rev-parse", "--is-bare-repository"]);
    if (isBare === null) return false;
    if (isBare.trim() !== "true") {
      const hasCommit = yield* git(["rev-parse", "--quiet", "--verify", "HEAD^{commit}"]);
      if (hasCommit === null) return false;
      const hasIndex = yield* fileSystem
        .exists(path.join(gitDir.value, "index"))
        .pipe(Effect.orElseSucceed(() => true));
      if (hasIndex) return false;
    }

    // Pre-2.36 Git rejects worktree list -z; normalize its line output to NUL records.
    const worktrees =
      (yield* git(["worktree", "list", "--porcelain", "-z"])) ??
      (yield* git(["worktree", "list", "--porcelain"]))?.replaceAll("\n", "\0") ??
      null;
    if (worktrees === null) return false;
    // The first entry is the main worktree, which Git reports as the metadata directory here.
    const linkedWorktreePaths = splitNul(worktrees)
      .filter((field) => field.startsWith("worktree "))
      .slice(1)
      .map((field) => field.slice("worktree ".length));
    for (const worktreePath of linkedWorktreePaths) {
      const worktree = yield* realPath(worktreePath);
      if (worktree._tag === "Some" && isInside(root.value, worktree.value)) return true;
    }
    return false;
  });
});

/**
 * Points a moved project's thread worktrees at their repositories' new folders, as
 * `git worktree repair` would, except that repair also takes every other worktree a repository
 * lists. Paths and branch names repeat across repositories, so a repository must hold checkpoints
 * of every thread recorded at the checkout. Answers whether the project's old folder is gone.
 */
export const makeRelinkMovedWorktrees = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const env = unsetInheritedRepositoryEnv(process.env, yield* HostProcess.Platform);
  const sameFolder = (left: string, right: string) =>
    normalizeProjectPathForComparison(left) === normalizeProjectPathForComparison(right);
  // Only a confirmed absence counts: a folder that cannot be read may still be there.
  const isGone = (target: string) =>
    fileSystem.stat(target).pipe(
      Effect.as(false),
      Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound")),
    );
  // Git records real paths. A folder that is gone has none, so resolve the part that still exists.
  const formerRealPath = (target: string): Effect.Effect<string, PlatformError.PlatformError> =>
    fileSystem.realPath(target).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound" && path.dirname(target) !== target,
        () =>
          Effect.map(formerRealPath(path.dirname(target)), (parent) =>
            path.join(parent, path.basename(target)),
          ),
      ),
    );
  const git = (args: ReadonlyArray<string>) =>
    processRunner
      .run({ command: "git", args, env, timeout: "10 seconds", timeoutBehavior: "timedOutResult" })
      .pipe(Effect.map((result) => (result.code === 0 && !result.timedOut ? result.stdout : null)));

  // Untraced: steps of the relink below, which has the span.
  const worktreesDirs = Effect.fnUntraced(function* (previousPath: string, repositoryPath: string) {
    const root = yield* fileSystem.realPath(repositoryPath);
    const commonDir = yield* git(["-C", root, "rev-parse", "--git-common-dir"]);
    if (commonDir === null) return null;
    const current = path.resolve(root, commonDir.replace(/\r?\n$/, ""), "worktrees");
    if (!(yield* fileSystem.exists(current))) return null;
    // The folder may be below its repository's root, so the old Git directory is found by its
    // position relative to the folder.
    const previous = path.resolve(
      yield* formerRealPath(previousPath),
      path.relative(root, current),
    );
    return { current, previous };
  });
  const relink = Effect.fnUntraced(function* (
    dirs: { readonly current: string; readonly previous: string },
    checkout: MovedCheckout,
  ) {
    const gitFile = path.join(checkout.worktreePath, ".git");
    const oldTarget = parseGitfileTarget(yield* fileSystem.readFileString(gitFile));
    if (oldTarget === undefined) return;
    const oldTargetPath = path.resolve(checkout.worktreePath, oldTarget);
    // Another repository may own this path by now, and be offline rather than moved.
    if (!sameFolder(yield* formerRealPath(path.dirname(oldTargetPath)), dirs.previous)) return;
    if (!(yield* isGone(oldTargetPath))) return;
    const target = path.join(dirs.current, path.basename(oldTargetPath));
    const listed = (yield* fileSystem.readFileString(path.join(target, "gitdir"))).trim();
    const listedWorktree = path.dirname(path.resolve(target, listed));
    if (
      !sameFolder(
        yield* fileSystem.realPath(listedWorktree),
        yield* fileSystem.realPath(checkout.worktreePath),
      )
    )
      return;
    // A thread without checkpoints says nothing. One whose checkpoints are all elsewhere says
    // the checkout is another repository's, whatever an earlier thread at this path left here.
    const witnesses = checkout.threads.filter((prefixes) => prefixes.length > 0);
    const held = yield* Effect.forEach(witnesses, (prefixes) =>
      git([
        "--git-dir",
        target,
        "for-each-ref",
        "--count=1",
        "--format=%(refname)",
        ...prefixes,
      ]).pipe(Effect.map((refs) => refs !== null && refs.trim() !== "")),
    );
    if (held.length === 0 || held.includes(false)) {
      yield* Effect.logWarning(
        "Left a moved project's worktree alone: its threads' checkpoints do not all show the repository is theirs",
        { worktreePath: checkout.worktreePath },
      );
      return;
    }
    yield* writeFileStringAtomically({
      filePath: gitFile,
      contents: `gitdir: ${target.split(path.sep).join("/")}\n`,
    });
  });

  return Effect.fn("ProjectService.relinkMovedWorktrees")(function* <E, R>(
    previousRoot: string,
    workspaceRoot: string,
    /** Read only once the old folder is known to be gone. */
    readCheckouts: Effect.Effect<ReadonlyArray<MovedCheckout>, E, R>,
  ) {
    // While the old folder exists, the new one is a copy or another clone.
    if (!(yield* isGone(previousRoot).pipe(Effect.timeout("10 seconds")))) return false;
    const checkouts = (yield* readCheckouts).filter(({ repositoryPath }) =>
      isWithinRoot(path, repositoryPath, previousRoot),
    );
    for (const previousPath of new Set(checkouts.map(({ repositoryPath }) => repositoryPath))) {
      const dirs = yield* worktreesDirs(
        previousPath,
        path.join(workspaceRoot, path.relative(previousRoot, previousPath)),
      ).pipe(
        Effect.timeout("30 seconds"),
        Effect.catchCause((cause) => Effect.logWarning(cause).pipe(Effect.as(null))),
      );
      if (dirs === null) continue;
      for (const checkout of checkouts)
        if (checkout.repositoryPath === previousPath)
          yield* relink(dirs, checkout).pipe(
            Effect.timeout("10 seconds"),
            Effect.ignoreCause({ log: true }),
          );
    }
    return true;
  });
});
