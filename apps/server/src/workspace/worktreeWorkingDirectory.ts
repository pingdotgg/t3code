import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isWithinRoot } from "./KnownWorkspaces.ts";

// Only a missing `.git` says to look further up: one that cannot be read may be the repository's.
const findRepository = Effect.fnUntraced(
  function* (projectRoot: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let folder = projectRoot;
    while (!(yield* fileSystem.exists(path.join(folder, ".git")))) {
      const parent = path.dirname(folder);
      if (parent === folder) return undefined;
      folder = parent;
    }
    return folder;
  },
  Effect.orElseSucceed(() => undefined),
);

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
  Effect.orElseSucceed(() => false),
);

/**
 * Where a project's threads work in a worktree, which checks out the whole repository: the place
 * of the project's own folder in it. `subfolder` is undefined for a project that is a repository's
 * root or in none, and `path` is undefined when the worktree is that place, or its branch has no
 * such folder. Decided once, when a thread gets its worktree, and kept as `workingDirectory`.
 */
export const worktreeWorkingDirectory = Effect.fn("worktreeWorkingDirectory")(function* (input: {
  readonly projectRoot: string;
  readonly worktreePath: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Git makes the worktree of the repository a linked project folder really is in.
  const projectRoot = yield* fileSystem
    .realPath(input.projectRoot)
    .pipe(Effect.orElseSucceed(() => path.resolve(input.projectRoot)));
  const repository = yield* findRepository(projectRoot);
  if (repository === undefined || repository === projectRoot) {
    return { subfolder: undefined, path: undefined };
  }
  const subfolder = path.relative(repository, projectRoot);
  const folder = path.join(input.worktreePath, subfolder);
  const usable = yield* isFolderInWorktree(folder, input.worktreePath);
  return { subfolder, path: usable ? folder : undefined };
});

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
  return (yield* isFolderInWorktree(workingDirectory, worktreePath))
    ? workingDirectory
    : worktreePath;
});
