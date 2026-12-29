import { ReadingPathInvalid } from "@t3tools/contracts/pipelineReadingPath";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import { projectFolders } from "../../workspace/WorkspaceFolders.ts";
import { makeGitSource, ReadingPathSourceError } from "./gitSource.ts";

type Repositories = readonly { readonly name: string; readonly cwd: string }[];
export const makeTargets = Effect.gen(function* () {
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* Projects.ProjectStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const vcs = yield* VcsProcess.VcsProcess;
  const source = yield* makeGitSource;

  const roots = Effect.fn("ReadingPath.projectRoots")(function* (projectId: ProjectId) {
    const project = yield* projects
      .get(projectId)
      .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
    if (Option.isNone(project)) return yield* new ReadingPathInvalid({ code: "project" });
    const row = project.value;
    const folders = [
      { path: row.workspaceRoot, name: path.basename(row.workspaceRoot) },
      ...(yield* projectFolders(row).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      )),
    ];
    const found = yield* Effect.forEach(
      folders,
      (folder) =>
        Effect.gen(function* () {
          if (!(yield* fs.exists(path.join(folder.path, ".git")))) return null;
          return { name: folder.name, cwd: yield* fs.realPath(folder.path) };
        }),
      { concurrency: 4 },
    ).pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
    if (!found.some(Boolean)) {
      const cwd = yield* fs
        .realPath(row.workspaceRoot)
        .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
      return { cwd, name: path.basename(cwd) };
    }
    return [
      ...new Map(found.flatMap((root) => (root ? ([[root.cwd, root]] as const) : []))).values(),
    ];
  });

  const worktrees = Effect.fn("ReadingPath.worktrees")(function* (
    roots: Repositories,
    include: (cwd: string) => boolean,
  ) {
    const grouped = yield* Effect.forEach(
      roots,
      (root) =>
        gitDriver.listWorktreePaths(root.cwd, include).pipe(
          Effect.map((paths) => paths.map((cwd) => ({ name: root.name, cwd }))),
          Effect.mapError((cause) => new ReadingPathSourceError({ code: "git", cause })),
        ),
      { concurrency: 4 },
    );
    return [...new Map([...roots, ...grouped.flat()].map((root) => [root.cwd, root])).values()];
  });

  const mounted = Effect.fn("DiffWorkbench.mounted")(function* (input: {
    projectId: ProjectId;
    threadId?: string;
  }) {
    const known = yield* roots(input.projectId);
    if (!Array.isArray(known) || !input.threadId) return known;
    const [thread] = yield* sql<{ cwd: string | null }>`
      SELECT json_extract(payload_json, '$.worktreePath') AS cwd
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${input.threadId} AND project_id = ${input.projectId} AND deleted_at IS NULL
    `;
    const cwd = thread?.cwd;
    if (!cwd) return known;
    const active = (yield* worktrees(known, (root) => isWithinRoot(path, root, cwd))).filter(
      (root) => isWithinRoot(path, root.cwd, cwd),
    );
    return [...active, ...known.filter((root) => !active.some((item) => item.name === root.name))];
  });

  const gh = Effect.fn("ReadingPath.github")(function* (
    cwd: string,
    args: readonly string[],
    options?: { readonly timeoutMs?: number },
  ) {
    const result = yield* vcs
      .run({
        operation: "ReadingPath.github",
        command: "gh",
        cwd,
        args,
        timeoutMs: options?.timeoutMs ?? 12_000,
        maxOutputBytes: 256_000,
        env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_PAGER: "cat" },
      })
      .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "github", cause })));
    if (result.stdoutTruncated)
      return yield* new ReadingPathSourceError({ code: "limit", cause: "GitHub metadata" });
    return result.stdout;
  });

  return { source, mounted, gh };
});
