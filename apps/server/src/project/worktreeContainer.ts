import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import * as ProcessRunner from "../processRunner.ts";
import { explicitBareRepositoryEnv, unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

export const parseGitfileTarget = (contents: string): string | undefined => {
  const prefix = "gitdir: ";
  if (!contents.startsWith(prefix)) return undefined;
  const target = contents.slice(prefix.length).replace(/[\r\n]+$/u, "");
  return target === "" ? undefined : target;
};

/** A thread's worktree, with the ref prefixes of the checkpoints the thread took. */
export interface MovedWorktree {
  readonly worktreePath: string;
  readonly checkpointRefPrefixes: ReadonlyArray<string>;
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
 * Points a moved project's thread worktrees at its repository's new folder, as `git worktree repair`
 * would, except that repair also takes every other worktree the repository lists. Paths and branch
 * names repeat across repositories, so the new one must hold checkpoints the thread took.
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

  // Untraced: one step of the relink below, which has the span.
  const relink = Effect.fnUntraced(function* (
    oldWorktreesDir: string,
    worktreesDir: string,
    worktree: MovedWorktree,
  ) {
    const gitFile = path.join(worktree.worktreePath, ".git");
    const oldTarget = parseGitfileTarget(yield* fileSystem.readFileString(gitFile));
    if (oldTarget === undefined) return;
    const oldTargetPath = path.resolve(worktree.worktreePath, oldTarget);
    // Another repository may own this path by now, and be offline rather than moved.
    if (!sameFolder(yield* formerRealPath(path.dirname(oldTargetPath)), oldWorktreesDir)) return;
    if (!(yield* isGone(oldTargetPath))) return;
    const target = path.join(worktreesDir, path.basename(oldTargetPath));
    const listed = (yield* fileSystem.readFileString(path.join(target, "gitdir"))).trim();
    const listedWorktree = path.dirname(path.resolve(target, listed));
    if (
      !sameFolder(
        yield* fileSystem.realPath(listedWorktree),
        yield* fileSystem.realPath(worktree.worktreePath),
      )
    )
      return;
    const checkpoints =
      worktree.checkpointRefPrefixes.length === 0
        ? null
        : yield* git([
            "--git-dir",
            target,
            "for-each-ref",
            "--count=1",
            "--format=%(refname)",
            ...worktree.checkpointRefPrefixes,
          ]);
    if (checkpoints === null || checkpoints.trim() === "") {
      yield* Effect.logWarning(
        "Left a moved project's worktree alone: the repository has none of its thread's checkpoints",
        { worktreePath: worktree.worktreePath },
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
    /** Read only once the folder is known to be a moved repository with linked worktrees. */
    readWorktrees: Effect.Effect<ReadonlyArray<MovedWorktree>, E, R>,
  ) {
    const moved = yield* Effect.gen(function* () {
      // While the old folder exists, the new one is a copy or another clone.
      if (!(yield* isGone(previousRoot))) return null;
      const root = yield* fileSystem.realPath(workspaceRoot);
      const commonDir = yield* git(["-C", root, "rev-parse", "--git-common-dir"]);
      if (commonDir === null) return null;
      const worktreesDir = path.resolve(root, commonDir.replace(/\r?\n$/, ""), "worktrees");
      if (!(yield* fileSystem.exists(worktreesDir))) return null;
      // The project may be a subfolder of its repository, so the old Git directory is found by
      // its position relative to the project.
      const oldWorktreesDir = path.resolve(
        yield* formerRealPath(previousRoot),
        path.relative(root, worktreesDir),
      );
      return { worktreesDir, oldWorktreesDir };
    }).pipe(Effect.timeout("30 seconds"));
    if (moved === null) return;
    for (const worktree of yield* readWorktrees)
      yield* relink(moved.oldWorktreesDir, moved.worktreesDir, worktree).pipe(
        Effect.timeout("10 seconds"),
        Effect.ignoreCause({ log: true }),
      );
  });
});
