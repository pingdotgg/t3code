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
 * Points the worktrees of a moved project's threads at its repository's new folder. This writes what
 * `git worktree repair` would, but even given one path that also takes over every other worktree
 * the repository lists, including those another copy of it owns by now.
 */
export const makeRelinkMovedWorktrees = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const env = unsetInheritedRepositoryEnv(process.env, yield* HostProcess.Platform);
  // Only a confirmed absence counts: a folder that cannot be read may still be there.
  const isGone = (target: string) =>
    fileSystem.stat(target).pipe(
      Effect.as(false),
      Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound")),
    );
  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.map(normalizeProjectPathForComparison));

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

  const relink = Effect.fnUntraced(function* (
    oldWorktreesDir: string,
    worktreesDir: string,
    worktreePath: string,
    branch: string | null,
  ) {
    const gitFile = path.join(worktreePath, ".git");
    const oldTarget = parseGitfileTarget(yield* fileSystem.readFileString(gitFile)) ?? "";
    const oldTargetPath = path.resolve(worktreePath, oldTarget);
    // Another repository may own this path by now, and be offline rather than moved.
    const linkedDir = yield* formerRealPath(path.dirname(oldTargetPath));
    if (
      normalizeProjectPathForComparison(linkedDir) !==
      normalizeProjectPathForComparison(oldWorktreesDir)
    )
      return;
    const target = path.join(worktreesDir, path.basename(oldTargetPath));
    const listed = (yield* fileSystem.readFileString(path.join(target, "gitdir"))).trim();
    const listedPath = path.resolve(target, listed);
    if (!(yield* isGone(oldTargetPath))) return;
    if ((yield* realPath(path.dirname(listedPath))) !== (yield* realPath(worktreePath))) return;
    // The new folder may hold a different repository that still lists a worktree it once had at this
    // path. File times do not tell them apart: Git may write the link last, and a copy renews them.
    const head = yield* processRunner.run({
      command: "git",
      args: ["--git-dir", target, "symbolic-ref", "--quiet", "HEAD"],
      env,
    });
    if (branch === null || head.stdout.trim() !== `refs/heads/${branch}`) {
      yield* Effect.logWarning(
        "Left a moved project's worktree alone: its thread's branch is not checked out there",
        { worktreePath },
      );
      return;
    }
    yield* writeFileStringAtomically({
      filePath: gitFile,
      contents: `gitdir: ${target.split(path.sep).join("/")}\n`,
    });
  });

  return Effect.fn("ProjectService.relinkMovedWorktrees")(function* (
    previousRoot: string,
    workspaceRoot: string,
    threads: ReadonlyArray<{
      readonly worktreePath: string | null;
      readonly branch: string | null;
    }>,
  ) {
    // While the old folder exists, the new one is a copy or another clone.
    if (!(yield* isGone(previousRoot).pipe(Effect.timeout("10 seconds")))) return;
    const root = yield* fileSystem.realPath(workspaceRoot).pipe(Effect.timeout("10 seconds"));
    const args = ["-C", root, "rev-parse", "--git-common-dir"];
    const result = yield* processRunner.run({
      command: "git",
      args,
      env,
      timeout: "10 seconds",
      timeoutBehavior: "timedOutResult",
    });
    if (result.code !== 0 || result.timedOut) return;
    const worktreesDir = path.resolve(root, result.stdout.replace(/\r?\n$/, ""), "worktrees");
    // The project may be a subfolder of its repository, so the Git directory is found by its
    // position relative to the project.
    const oldWorktreesDir = path.resolve(
      yield* formerRealPath(previousRoot).pipe(Effect.timeout("10 seconds")),
      path.relative(root, worktreesDir),
    );
    for (const { worktreePath, branch } of threads)
      if (worktreePath !== null)
        yield* relink(oldWorktreesDir, worktreesDir, worktreePath, branch).pipe(
          Effect.timeout("10 seconds"),
          Effect.ignoreCause({ log: true }),
        );
  });
});
