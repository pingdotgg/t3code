import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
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

/** Where threads of a moved project work: one worktree, or the checkouts of one task folder. */
export interface MovedWorkspace {
  readonly checkouts: ReadonlyArray<{
    /** Where the checkout's repository was before the move. */
    readonly repositoryPath: string;
    readonly worktreePath: string;
  }>;
  /** For each thread recorded there, the ref prefixes of its checkpoints. */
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
 * lists. Paths and branch names repeat across repositories, so the moved ones must hold checkpoints
 * of every thread recorded at a workspace. Answers the workspaces now linked to the new folders.
 */
export const makeRelinkMovedWorktrees = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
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
  // Read from the environment when a project moves, not at every server start.
  const git = (args: ReadonlyArray<string>) =>
    processRunner
      .run({
        command: "git",
        args,
        env: unsetInheritedRepositoryEnv(process.env, platform),
        timeout: "10 seconds",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.map((result) => (result.code === 0 && !result.timedOut ? result.stdout : null)));

  // Untraced: steps of the relink below, which has the span.
  const worktreesDirs = Effect.fnUntraced(function* (previousPath: string, repositoryPath: string) {
    const root = yield* fileSystem.realPath(repositoryPath);
    const commonDir = yield* git(["-C", root, "rev-parse", "--git-common-dir"]);
    if (commonDir === null) return null;
    const current = path.resolve(root, commonDir.replace(/\r?\n$/, ""), "worktrees");
    // The folder may be below its repository's root, so the old Git directory is found by its
    // position relative to the folder.
    const previous = path.resolve(
      yield* formerRealPath(previousPath),
      path.relative(root, current),
    );
    return { current, previous };
  });
  /** The checkout's entry in the moved repository, and whether its link still names the old folder. */
  const inspect = Effect.fnUntraced(function* (
    dirs: { readonly current: string; readonly previous: string },
    worktreePath: string,
  ) {
    const gitFile = path.join(worktreePath, ".git");
    const linked = parseGitfileTarget(yield* fileSystem.readFileString(gitFile));
    if (linked === undefined) return null;
    const linkedPath = path.resolve(worktreePath, linked);
    const linkedDir = yield* formerRealPath(path.dirname(linkedPath));
    const stale = !sameFolder(linkedDir, dirs.current);
    // Another repository may own this path by now, and be offline rather than moved.
    if (stale && !(sameFolder(linkedDir, dirs.previous) && (yield* isGone(linkedPath))))
      return null;
    const target = path.join(dirs.current, path.basename(linkedPath));
    const listed = (yield* fileSystem.readFileString(path.join(target, "gitdir"))).trim();
    const listedWorktree = path.dirname(path.resolve(target, listed));
    return sameFolder(
      yield* fileSystem.realPath(listedWorktree),
      yield* fileSystem.realPath(worktreePath),
    )
      ? { gitFile, target, stale }
      : null;
  });
  const holdsCheckpoint = (target: string, prefixes: ReadonlyArray<string>) =>
    git([
      "--git-dir",
      target,
      "for-each-ref",
      "--count=1",
      "--format=%(refname)",
      ...prefixes,
    ]).pipe(Effect.map((refs) => refs !== null && refs.trim() !== ""));

  return Effect.fn("ProjectService.relinkMovedWorktrees")(function* <
    Workspace extends MovedWorkspace,
    E,
    R,
  >(
    previousRoot: string,
    workspaceRoot: string,
    /** Read only once the old folder is known to be gone. */
    readWorkspaces: Effect.Effect<ReadonlyArray<Workspace>, E, R>,
  ) {
    // While the old folder exists, the new one is a copy or another clone.
    if (!(yield* isGone(previousRoot).pipe(Effect.timeout("10 seconds")))) return [];
    const repositories = new Map<string, Effect.Success<ReturnType<typeof worktreesDirs>>>();
    const dirsOf = Effect.fnUntraced(function* (previousPath: string) {
      const known = repositories.get(previousPath);
      if (known !== undefined) return known;
      const dirs = yield* worktreesDirs(
        previousPath,
        path.join(workspaceRoot, path.relative(previousRoot, previousPath)),
      );
      repositories.set(previousPath, dirs);
      return dirs;
    });
    // A task folder is one unit: a repository its thread never changed holds no checkpoint, so
    // the folder is the moved project's when all its checkouts are and its threads' checkpoints
    // are in some of them. A thread whose checkpoints are all elsewhere says it is another's.
    const relink = Effect.fnUntraced(function* (workspace: Workspace) {
      const entries: Array<NonNullable<Effect.Success<ReturnType<typeof inspect>>>> = [];
      for (const checkout of workspace.checkouts) {
        if (!isWithinRoot(path, checkout.repositoryPath, previousRoot)) continue;
        const dirs = yield* dirsOf(checkout.repositoryPath);
        const entry = dirs === null ? null : yield* inspect(dirs, checkout.worktreePath);
        if (entry === null) return false;
        entries.push(entry);
      }
      if (entries.length === 0) return false;
      const stale = entries.filter((entry) => entry.stale);
      if (stale.length === 0) return true;
      const witnesses = workspace.threads.filter((prefixes) => prefixes.length > 0);
      const held = yield* Effect.forEach(witnesses, (prefixes) =>
        Effect.findFirst(entries, ({ target }) => holdsCheckpoint(target, prefixes)).pipe(
          Effect.map(Option.isSome),
        ),
      );
      if (held.length === 0 || held.includes(false)) {
        yield* Effect.logWarning(
          "Left a moved project's worktrees alone: its threads' checkpoints do not show the repository is theirs",
          { worktreePaths: workspace.checkouts.map((checkout) => checkout.worktreePath) },
        );
        return false;
      }
      for (const { gitFile, target } of stale)
        yield* writeFileStringAtomically({
          filePath: gitFile,
          contents: `gitdir: ${target.split(path.sep).join("/")}\n`,
        });
      return true;
    });
    return yield* Effect.filter(yield* readWorkspaces, (workspace) =>
      relink(workspace).pipe(
        Effect.timeout("30 seconds"),
        Effect.catchCause((cause) => Effect.logWarning(cause).pipe(Effect.as(false))),
      ),
    );
  });
});
