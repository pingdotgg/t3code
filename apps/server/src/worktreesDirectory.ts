import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import { parseGitfileTarget } from "./project/worktreeContainer.ts";
import { makeResolveWorktreeLocation, makeWorktreeOwnershipReader } from "./worktreeOwnership.ts";
import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";

// `git worktree remove` skips pnpm junctions on Windows, leaving these behind without a checkout.
const LEFTOVER_WORKTREE_ENTRIES = new Set(["node_modules", ".next"]);

/** True when a worktree folder holds no `.git` entry and only empty or known leftover directories. */
export const isLeftoverWorktreeDirectory = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
) =>
  fileSystem.exists(path.join(worktreePath, ".git")).pipe(
    Effect.flatMap((hasGit) =>
      hasGit
        ? Effect.succeed(false)
        : fileSystem.readDirectory(worktreePath).pipe(
            Effect.flatMap((entries) =>
              Effect.forEach(entries, (entry) =>
                LEFTOVER_WORKTREE_ENTRIES.has(entry)
                  ? fileSystem
                      .stat(path.join(worktreePath, entry))
                      .pipe(Effect.map((info) => info.type === "Directory"))
                  : Effect.succeed(false),
              ),
            ),
            Effect.map((leftovers) => leftovers.every(Boolean)),
          ),
    ),
    Effect.orElseSucceed(() => false),
  );

/** Null for filesystem roots or settings not absolute on this host, including synced foreign-platform paths. */
export function resolveWorktreesDirectory(
  setting: string,
  defaultDir: string,
  path: Path.Path,
  home: string,
): string | null {
  if (setting === "") return defaultDir;
  const expanded = expandHomePath(setting, home);
  if (expanded.includes("\0") || !path.isAbsolute(expanded)) return null;
  if (path.sep === "\\" && path.parse(expanded).root.length === 1) return null;
  const resolved = path.resolve(expanded);
  return isFilesystemRoot(resolved, path) ? null : resolved;
}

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

// Client paths are untrusted. Limit recreation to legacy managed paths and recorded checkouts.
export const makeIsManagedWorktreePath = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const ownership = yield* makeWorktreeOwnershipReader;

  const realLocation = yield* makeResolveWorktreeLocation;

  return Effect.fn("worktreesDirectory.isManagedWorktreePath")(function* (
    worktreePath: string,
    options?: { readonly repositoryPath?: string },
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
    const legacy = roots.some((root) => {
      if (isFilesystemRoot(root, path)) return false;
      const relative = path.relative(root, candidate);
      const segments = relative.split(path.sep);
      return (
        !path.isAbsolute(relative) &&
        segments.length === 2 &&
        segments.every((segment) => segment !== "" && segment !== "..")
      );
    });
    const record = yield* ownership.read(worktreePath);
    if (legacy && record === null) return true;
    if (record === null) return false;
    if (options?.repositoryPath !== undefined) {
      const expectedCommonDir = yield* ownership.resolveRepositoryCommonDir(options.repositoryPath);
      if (expectedCommonDir === null || record.commonDir !== expectedCommonDir) return false;
    }
    // Recreating a missing or leftover-only folder needs the host record for this repository. An
    // existing checkout must also carry its matching Git admin marker, since a manual worktree can
    // reuse the same path.
    const exists = yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
    if (!exists) return true;
    const parent = yield* realLocation(path.dirname(worktreePath));
    if (candidate !== path.join(parent, path.basename(worktreePath))) return false;
    const dotGit = path.join(worktreePath, ".git");
    if (!(yield* fileSystem.exists(dotGit).pipe(Effect.orElseSucceed(() => true)))) {
      return yield* isLeftoverWorktreeDirectory(fileSystem, path, worktreePath);
    }
    const adminDir = yield* fileSystem.readFileString(dotGit).pipe(
      Effect.map(parseGitfileTarget),
      Effect.orElseSucceed(() => undefined),
    );
    return (
      adminDir !== undefined &&
      (yield* ownership.matches(worktreePath, path.resolve(worktreePath, adminDir)))
    );
  });
});
