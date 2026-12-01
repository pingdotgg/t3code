import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { explicitBareRepositoryEnv, unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

export const parseGitfileTarget = (contents: string): string | undefined => {
  const prefix = "gitdir: ";
  if (!contents.startsWith(prefix)) return undefined;
  const target = contents.slice(prefix.length).replace(/[\r\n]+$/u, "");
  return target === "" ? undefined : target;
};

const splitNul = (stdout: string) => stdout.split("\0").filter((entry) => entry !== "");

const makeGit = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const env = {
    ...unsetInheritedRepositoryEnv(process.env, platform),
    ...explicitBareRepositoryEnv(process.env, platform),
  };
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    processRunner
      .run({
        command: "git",
        args: ["-C", cwd, ...args],
        env,
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.map((result) => (result.code === 0 && !result.timedOut ? result.stdout : null)),
        Effect.orElseSucceed(() => null),
      );
  // Pre-2.36 Git rejects worktree list -z; normalize its line output to NUL records.
  // The first entry is the main worktree (for a bare repository, its metadata directory).
  const listWorktrees = Effect.fnUntraced(function* (cwd: string) {
    const worktrees =
      (yield* git(cwd, ["worktree", "list", "--porcelain", "-z"])) ??
      (yield* git(cwd, ["worktree", "list", "--porcelain"]))?.replaceAll("\n", "\0") ??
      null;
    if (worktrees === null) return null;
    return splitNul(worktrees)
      .filter((field) => field.startsWith("worktree "))
      .map((field) => field.slice("worktree ".length));
  });
  return { git, listWorktrees };
});

/**
 * The main worktree of the repository whose linked worktree is exactly `workspaceRoot`, or
 * undefined for a main worktree, a subfolder, or anything Git cannot answer for.
 */
export const makeLinkedWorktreeMain = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const { listWorktrees } = yield* makeGit;
  const realPath = (target: string) => fileSystem.realPath(target).pipe(Effect.option);

  return Effect.fn("ProjectService.linkedWorktreeMain")(function* (workspaceRoot: string) {
    const root = yield* realPath(workspaceRoot);
    if (root._tag === "None") return undefined;
    const [main, ...linked] = (yield* listWorktrees(workspaceRoot)) ?? [];
    if (main === undefined) return undefined;
    for (const worktreePath of linked) {
      const worktree = yield* realPath(worktreePath);
      if (worktree._tag === "Some" && worktree.value === root.value) return main;
    }
    return undefined;
  });
});

/**
 * Whether a folder only holds a repository's metadata and worktrees: its `.git` file points at
 * metadata inside it, a linked worktree lives inside it, and either the repository is bare or it
 * has commits but no index. A checkout whose tracked files are all deleted keeps its index, and a
 * fresh one has no commit. Anything this cannot establish answers false.
 */
export const makeIsWorktreeContainer = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { git: gitIn, listWorktrees } = yield* makeGit;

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

    const git = (args: ReadonlyArray<string>) => gitIn(workspaceRoot, args);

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

    const worktrees = yield* listWorktrees(workspaceRoot);
    if (worktrees === null) return false;
    const linkedWorktreePaths = worktrees.slice(1);
    for (const worktreePath of linkedWorktreePaths) {
      const worktree = yield* realPath(worktreePath);
      if (worktree._tag === "Some" && isInside(root.value, worktree.value)) return true;
    }
    return false;
  });
});
