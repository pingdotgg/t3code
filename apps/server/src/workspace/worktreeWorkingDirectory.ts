import type { TaskFolder } from "@t3tools/contracts/workspaceFolders";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isWithinRoot } from "./KnownWorkspaces.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";

const isMissingFolderError = (error: {
  readonly reason: { readonly _tag: string; readonly cause?: unknown };
}) => {
  if (error.reason._tag === "NotFound") return true;
  if (error.reason._tag !== "BadResource") return false;
  const cause = error.reason.cause;
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOTDIR";
};

// A repository has a gitfile, or a `.git` directory containing HEAD. Partial directories are skipped.
const findRepository = Effect.fnUntraced(function* (projectRoot: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let folder = projectRoot;
  while (true) {
    const gitEntry = yield* fileSystem
      .stat(path.join(folder, ".git"))
      .pipe(Effect.catchIf(isMissingFolderError, () => Effect.succeed(null)));
    if (
      gitEntry !== null &&
      (gitEntry.type !== "Directory" ||
        (yield* fileSystem
          .stat(path.join(folder, ".git", "HEAD"))
          .pipe(Effect.catchIf(isMissingFolderError, () => Effect.succeed(null)))))
    ) {
      return folder;
    }
    const parent = path.dirname(folder);
    if (parent === folder) return undefined;
    folder = parent;
  }
});

// A branch can hold a link there that leaves the checkout.
const isFolderInWorktree = Effect.fnUntraced(
  function* (folder: string, worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if ((yield* fileSystem.stat(folder)).type !== "Directory") return false;
    return isWithinRoot(
      path,
      yield* fileSystem.realPath(folder),
      yield* fileSystem.realPath(worktreePath),
    );
  },
  (effect) => effect.pipe(Effect.catchIf(isMissingFolderError, () => Effect.succeed(false))),
);

/** The project's place in its repository; undefined for a repository's root, or outside one. */
export const projectSubfolder = Effect.fn("projectSubfolder")(function* (root: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Git makes the worktree of the repository a linked project folder really is in.
  const projectRoot = yield* fileSystem
    .realPath(root)
    .pipe(Effect.catchIf(isMissingFolderError, () => Effect.succeed(path.resolve(root))));
  const repository = yield* findRepository(projectRoot);
  return repository === undefined || repository === projectRoot
    ? undefined
    : path.relative(repository, projectRoot);
});

/** That place in a worktree; undefined when its branch has no such folder. */
export const subfolderInWorktree = Effect.fn("subfolderInWorktree")(function* (
  subfolder: string | undefined,
  worktreePath: string,
) {
  if (subfolder === undefined) return undefined;
  const folder = (yield* Path.Path).join(worktreePath, subfolder);
  return (yield* isFolderInWorktree(folder, worktreePath)) ? folder : undefined;
});

/**
 * Where a project's threads work in a worktree, which checks out the whole repository: the place
 * of the project's own folder in it. Undefined when that is the worktree itself. Decided once,
 * when a thread gets its worktree, and kept as `workingDirectory`.
 */
export const worktreeWorkingDirectory = Effect.fn("worktreeWorkingDirectory")(function* (input: {
  readonly projectRoot: string;
  readonly worktreePath: string;
}) {
  return yield* subfolderInWorktree(yield* projectSubfolder(input.projectRoot), input.worktreePath);
});

/** Whether `worktreePath` names `taskFolder`'s laid-out folder for a plain project. */
export const isPlainProjectTaskFolder = Effect.fn("isPlainProjectTaskFolder")(function* (
  taskFolder: Pick<TaskFolder, "projectIsWorktree" | "projectPath"> | null,
  worktreePath: string,
) {
  if (taskFolder?.projectIsWorktree !== false) return false;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const requested = path.resolve(worktreePath);
  const projectPath = path.resolve(taskFolder.projectPath);
  if (
    normalizeProjectPathForComparison(requested) === normalizeProjectPathForComparison(projectPath)
  ) {
    return true;
  }
  const [realRequested, realProjectPath] = yield* Effect.all([
    TaskFolderStore.realLocation(fileSystem, path, requested),
    TaskFolderStore.realLocation(fileSystem, path, projectPath),
  ]);
  return (
    normalizeProjectPathForComparison(realRequested) ===
    normalizeProjectPathForComparison(realProjectPath)
  );
});

/**
 * The same for a worktree that may belong to a task folder. One laid out for a project that is not
 * a repository stands in for the project's folder itself, next to checkouts of other repositories.
 */
export const existingWorktreeWorkingDirectory = Effect.fn("existingWorktreeWorkingDirectory")(
  function* (input: { readonly projectRoot: string; readonly worktreePath: string }) {
    const folder = yield* worktreeWorkingDirectory(input);
    if (folder === undefined) return undefined;
    const store = yield* TaskFolderStore.TaskFolderStore;
    const taskFolder = yield* store.findContaining(input.worktreePath);
    return (yield* isPlainProjectTaskFolder(taskFolder, input.worktreePath)) ? undefined : folder;
  },
);

export interface ThreadFolders {
  readonly worktreePath: string | null;
  readonly workingDirectory?: string | undefined;
}

/**
 * The folder a thread works in now, null for one in its project folder. An agent can delete its
 * own `workingDirectory`, or switch to a branch where it is a link that leaves the checkout; the
 * thread then goes on at the root of its worktree.
 */
export const threadWorktreeDirectory = Effect.fn("threadWorktreeDirectory")(function* (
  thread: ThreadFolders,
) {
  const { worktreePath, workingDirectory } = thread;
  if (worktreePath === null || workingDirectory === undefined) return worktreePath;
  return yield* isFolderInWorktree(workingDirectory, worktreePath).pipe(
    Effect.map((isFolder) => (isFolder ? workingDirectory : worktreePath)),
    // The saved folder may disappear after launch. Runtime callers keep using the checkout root.
    Effect.orElseSucceed(() => worktreePath),
  );
});
