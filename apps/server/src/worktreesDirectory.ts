import type { WorktreePlacement } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";

/** Null for filesystem roots or settings not absolute on this host, including synced foreign-platform paths. */
export function resolveWorktreesDirectory(
  setting: string,
  defaultDir: string,
  path: Path.Path,
  home: string,
): string | null {
  if (setting === "") return defaultDir;
  const expanded = expandHomePath(setting, home);
  if (!path.isAbsolute(expanded)) return null;
  const resolved = path.resolve(expanded);
  return isFilesystemRoot(resolved, path) ? null : resolved;
}

/** The folder beside the project's repository: a subfolder project's own sibling would dirty that repository. */
export const siblingWorktreesDirectory = Effect.fnUntraced(function* (
  workspaceRoot: string,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  const root = path.resolve(workspaceRoot);
  let directory = root;
  while (!isFilesystemRoot(directory, path)) {
    const isRepository = yield* fileSystem
      .exists(path.join(directory, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isRepository) return `${directory}.worktrees`;
    directory = path.dirname(directory);
  }
  return `${root}.worktrees`;
});

/** Null when the folder is a link: an enclosing repository could commit one that points anywhere. */
export const trustedSiblingWorktreesDirectory = Effect.fnUntraced(function* (
  workspaceRoot: string,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  const directory = yield* siblingWorktreesDirectory(workspaceRoot, fileSystem, path);
  const isLink = yield* fileSystem.readLink(directory).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  return isLink ? null : directory;
});

/** The folder that holds a project's new worktrees; null when a shared worktrees setting is unusable. */
export const resolveWorktreeContainer = Effect.fnUntraced(function* (
  settings: {
    readonly worktreePlacement: WorktreePlacement;
    readonly worktreesDirectory: string;
  },
  workspaceRoot: string,
  defaultDir: string,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
) {
  if (settings.worktreePlacement === "project")
    return yield* siblingWorktreesDirectory(workspaceRoot, fileSystem, path);
  const parent = resolveWorktreesDirectory(settings.worktreesDirectory, defaultDir, path, home);
  return parent === null ? null : path.join(parent, path.basename(path.resolve(workspaceRoot)));
});

/** Callers re-check after resolving symlinks: a link can point at a root. */
export function isFilesystemRoot(directory: string, path: Path.Path): boolean {
  return path.dirname(directory) === directory;
}

export function managedWorktreesDirectories(
  settings: {
    readonly worktreesDirectory: string;
    readonly previousWorktreesDirectories: ReadonlyArray<string>;
  },
  defaultDir: string,
  path: Path.Path,
  home: string,
): ReadonlyArray<string> {
  const directories = new Set([defaultDir]);
  for (const setting of [settings.worktreesDirectory, ...settings.previousWorktreesDirectories]) {
    const directory = resolveWorktreesDirectory(setting, defaultDir, path, home);
    if (directory !== null) directories.add(directory);
  }
  return [...directories];
}

// Client paths/branches are untrusted; recreate only real paths matching managed-folder/repo/branch or <repository>.worktrees/branch.
export const makeIsManagedWorktreePath = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  // Match Git's symlink-following location: nearest real ancestor plus missing path components.
  const realLocation = (target: string): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : Effect.map(realLocation(parent), (real) => path.join(real, path.basename(target)));
      }),
    );

  return Effect.fn("worktreesDirectory.isManagedWorktreePath")(function* (
    worktreePath: string,
    workspaceRoot: string,
  ) {
    // git resolves a relative path against the project, not the server cwd.
    if (!path.isAbsolute(worktreePath)) return false;
    // Require normalized paths; Git and realPath disagree on .. after symlink traversal.
    if (path.resolve(worktreePath) !== worktreePath) return false;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => ({
        worktreesDirectory: "",
        previousWorktreesDirectories: [],
      })),
    );
    const roots = yield* Effect.forEach(
      managedWorktreesDirectories(
        settings,
        serverConfig.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      ),
      realLocation,
    );
    const candidate = yield* realLocation(worktreePath);
    const sibling = yield* trustedSiblingWorktreesDirectory(workspaceRoot, fileSystem, path);
    if (sibling !== null && path.dirname(candidate) === (yield* realLocation(sibling))) return true;
    return roots.some((root) => {
      if (isFilesystemRoot(root, path)) return false;
      const relative = path.relative(root, candidate);
      const segments = relative.split(path.sep);
      return (
        !path.isAbsolute(relative) &&
        segments.length === 2 &&
        segments.every((segment) => segment !== "" && segment !== "..")
      );
    });
  });
});
