// Client-supplied worktrees count only under managed folders or when Git lists them for the project.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isFilesystemRoot, managedWorktreesDirectories } from "../worktreesDirectory.ts";

export class UnknownWorkspaceError extends Schema.TaggedError<UnknownWorkspaceError>()(
  "UnknownWorkspaceError",
  {
    cwd: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `'${this.cwd}' is not a registered project, a tracked folder, a managed worktree, or a thread's worktree.`;
  }
}

/** Resolve candidate and root consistently before checking containment. */
export const isWithinRoot = (path: Path.Path, candidate: string, root: string) => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

export class KnownWorkspaces extends Context.Service<
  KnownWorkspaces,
  {
    /** Takes a symlink-resolved path. */
    readonly contains: (realPath: string) => Effect.Effect<boolean>;
    /** Like `assertContains`, but a missing `cwd`, such as a removed worktree, can still match. */
    readonly containsPath: (cwd: string) => Effect.Effect<boolean>;
    /** Fails unless `cwd` exists and resolves inside a known workspace. */
    readonly assertContains: (cwd: string) => Effect.Effect<void, UnknownWorkspaceError>;
  }
>()("t3/workspace/KnownWorkspaces") {}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;

  // Registered roots may be missing. Worktree entries must still resolve to grant access.
  const resolveRoot = (value: string, allowMissing = true) => {
    const resolvedPath = path.resolve(value);
    return fileSystem.realPath(resolvedPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.succeed(allowMissing && cause.reason._tag === "NotFound" ? resolvedPath : null),
      }),
      Effect.map((root) => (root === null || isFilesystemRoot(root, path) ? null : root)),
    );
  };

  const contains: KnownWorkspaces["Service"]["contains"] = Effect.fn("KnownWorkspaces.contains")(
    function* (realPath) {
      const within = (root: string | null) => root !== null && isWithinRoot(path, realPath, root);
      const worktreeSettings = yield* settings.getSettings.pipe(
        Effect.orElseSucceed(() => ({ worktreesDirectory: "", previousWorktreesDirectories: [] })),
      );
      const home = yield* HostProcess.HomeDirectory;
      const managedDirectories = managedWorktreesDirectories(
        worktreeSettings,
        config.worktreesDir,
        path,
        home,
      );
      const managed = (yield* Effect.forEach(managedDirectories, (root) =>
        resolveRoot(root),
      )).filter((root) => root !== null);
      if (managed.some(within)) return true;

      const projects = yield* projectStore.listShells().pipe(Effect.orElseSucceed(() => []));
      for (const project of projects) {
        if (within(yield* resolveRoot(project.workspaceRoot))) return true;
      }
      // After every project folder: most tracked folders sit inside one and need no lookup.
      for (const project of projects) {
        for (const folder of project.trackedFolders ?? []) {
          if (within(yield* resolveRoot(folder.path))) return true;
        }
      }

      const threads = yield* sql<{ readonly worktreePath: string; readonly projectId: string }>`
        SELECT DISTINCT
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END AS "worktreePath",
          project_id AS "projectId"
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      const projectWorktrees = new Map<string, ReadonlyArray<string>>();
      const isProjectWorktree = Effect.fnUntraced(function* (
        projectId: string,
        realWorktreePath: string,
      ) {
        const project = projects.find((candidate) => candidate.id === projectId);
        if (project === undefined) return false;
        let listed = projectWorktrees.get(projectId);
        if (listed === undefined) {
          listed = yield* git.listWorktreePaths(project.workspaceRoot).pipe(
            Effect.flatMap((paths) => Effect.forEach(paths, (root) => resolveRoot(root, false))),
            Effect.map((paths) => paths.filter((listedPath) => listedPath !== null)),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          );
          projectWorktrees.set(projectId, listed);
        }
        return listed.includes(realWorktreePath);
      });
      for (const { worktreePath, projectId } of threads) {
        // Relative paths use server cwd; managed paths still need resolution to reject symlinks elsewhere.
        if (!path.isAbsolute(worktreePath)) continue;
        const real = yield* resolveRoot(worktreePath, false);
        if (real === null || !within(real)) continue;
        const lexical = path.resolve(worktreePath);
        if (managedDirectories.some((directory) => isWithinRoot(path, lexical, directory))) {
          return true;
        }
        if (yield* isProjectWorktree(projectId, real)) return true;
      }
      return false;
    },
  );

  // Missing tails cannot be links, so the closest existing parent decides where they would live.
  const resolveThroughParent = (target: string): Effect.Effect<string | null> =>
    fileSystem.realPath(target).pipe(
      Effect.catchTags({
        PlatformError: (cause) => {
          const parent = path.dirname(target);
          return cause.reason._tag !== "NotFound" || parent === target
            ? Effect.succeed(null)
            : Effect.map(resolveThroughParent(parent), (real) =>
                real === null ? null : path.join(real, path.basename(target)),
              );
        },
      }),
    );

  const containsPath: KnownWorkspaces["Service"]["containsPath"] = Effect.fn(
    "KnownWorkspaces.containsPath",
  )(function* (cwd) {
    const resolved = yield* resolveThroughParent(path.resolve(cwd));
    return resolved !== null && !isFilesystemRoot(resolved, path) && (yield* contains(resolved));
  });

  const assertContains: KnownWorkspaces["Service"]["assertContains"] = Effect.fn(
    "KnownWorkspaces.assertContains",
  )(function* (cwd) {
    // `..` collapses on the path as named before symlinks resolve, as the write does.
    const realCwd = yield* fileSystem
      .realPath(path.resolve(cwd))
      .pipe(Effect.mapError((cause) => new UnknownWorkspaceError({ cwd, cause })));
    if (!(yield* contains(realCwd))) return yield* new UnknownWorkspaceError({ cwd });
  });

  return KnownWorkspaces.of({ contains, containsPath, assertContains });
});

export const layer = Layer.effect(KnownWorkspaces, make);
