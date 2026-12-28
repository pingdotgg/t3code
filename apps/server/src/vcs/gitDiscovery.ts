import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

// With inherited Git directories unset, a worktree needs a .git entry here or
// above the physical directory. Let Git decide when a path cannot be read.
export const hasNoGitEntry = Effect.fn("GitDiscovery.hasNoGitEntry")(
  function* (fileSystem: FileSystem.FileSystem, path: Path.Path, cwd: string, maxDepth?: number) {
    let folder = yield* fileSystem.realPath(cwd);
    if (maxDepth !== undefined && folder.split(path.sep).length > maxDepth) return false;
    while (!(yield* fileSystem.exists(path.join(folder, ".git")))) {
      const parent = path.dirname(folder);
      if (parent === folder) return true;
      folder = parent;
    }
    return false;
  },
  Effect.orElseSucceed(() => false),
);
