import { type ProjectContentMatch, ProjectWriteFileError } from "@t3tools/contracts/project";
import { type ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { type WorkspaceFolder } from "@t3tools/contracts/workspaceFolders";
import { type WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";

/** The project's workspace on disk. */
export interface WorkspaceOptions {
  /** The files by path from the workspace root; none unless set (see `WORKSPACE_FILES`). */
  readonly files?: Readonly<Record<string, string>>;
  /** What a path search finds for each query, ranked as the server's finder ranks it. */
  readonly searches?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** `searches` of one checkout, by its folder; they win over `searches` there. */
  readonly searchesIn?: Readonly<Record<string, Readonly<Record<string, ReadonlyArray<string>>>>>;
  /** What a content search finds for each query, as the server's ripgrep answers it; none otherwise. */
  readonly contentSearches?: Readonly<Record<string, ReadonlyArray<ProjectContentMatch>>>;
  /** Each thread's worktree setup, by thread id; a thread without one has none running. */
  readonly worktreeSetups?: Readonly<Record<string, WorktreeSetupSnapshot>>;
  /** Folders on the server's machine, by absolute path; any other path is missing. */
  readonly folders?: ReadonlyArray<string>;
  /** What every project lists as its folders: repositories found inside it, then added ones. */
  readonly listedFolders?: ReadonlyArray<WorkspaceFolder>;
  /** The server's project clones; none unless set. */
  readonly clones?: ReadonlyArray<ProjectCloneSnapshot>;
}

/**
 * The workspace as the server searches, reads and writes it by path. Every project shares the same files,
 * declares no worktree layout and has no task folders, and no clones unless `clones` names them.
 */
export const install = (ctx: ServerContext, options: WorkspaceOptions = {}) => {
  const files: Record<string, string> = { ...options.files };
  // The server ranks with a native file finder the fake can't reproduce, so a story gives each
  // query's answer; a workspace without files finds nothing.
  const searches = answer(ctx.host, WS_METHODS.projectsSearchEntries, ({ cwd, query }) => {
    const given = options.searchesIn?.[cwd]?.[query] ?? options.searches?.[query];
    if (given === undefined && Object.keys(files).length > 0) {
      ctx.miss(`a search for ${JSON.stringify(query)}, whose ranked answer the story never gave`);
    }
    return {
      // A trailing slash marks a folder, which the server names without one.
      entries: (given ?? []).map((path) =>
        path.endsWith("/")
          ? { path: path.slice(0, -1), kind: "directory" as const }
          : { path, kind: "file" as const },
      ),
      truncated: false,
    };
  });
  const contentSearches = answer(
    ctx.host,
    WS_METHODS.projectsSearchContents,
    ({ query, limit }) => {
      const matches = options.contentSearches?.[query] ?? [];
      return { matches: matches.slice(0, limit), truncated: matches.length > limit };
    },
  );
  // A folder's own entries: its files, and the folders on the way to deeper ones. Without a folder,
  // every entry of the workspace.
  answer(ctx.host, WS_METHODS.projectsListEntries, ({ directoryPath }) => {
    const prefix = directoryPath === undefined || directoryPath === "" ? "" : `${directoryPath}/`;
    const entries = new Map<string, "file" | "directory">();
    for (const path of Object.keys(files)) {
      if (!path.startsWith(prefix)) continue;
      const parts = path.slice(prefix.length).split("/");
      const depth = directoryPath === undefined ? parts.length : 1;
      for (let index = 1; index <= depth; index++) {
        const kind = index === parts.length ? "file" : "directory";
        entries.set(`${prefix}${parts.slice(0, index).join("/")}`, kind);
      }
    }
    return {
      entries: [...entries].map(([path, kind]) => ({ path, kind })),
      truncated: false,
    };
  });
  const reads = answer(ctx.host, WS_METHODS.projectsReadFile, ({ relativePath }) => {
    const contents = files[relativePath];
    return {
      relativePath,
      contents: contents ?? "",
      byteLength: new TextEncoder().encode(contents ?? "").length,
      truncated: false,
      exists: contents !== undefined,
    };
  });
  // A write naming `ifRevisions` replaces only those texts or its own, as the server's.
  const writes = answer(
    ctx.host,
    WS_METHODS.projectsWriteFile,
    ({ cwd, relativePath, contents, ifRevisions }) => {
      const disk = files[relativePath];
      const accepted = [...(ifRevisions ?? []), fileContentRevision(contents)];
      if (
        ifRevisions !== undefined &&
        (disk === undefined || !accepted.includes(fileContentRevision(disk)))
      ) {
        return Effect.fail(
          new ProjectWriteFileError({
            cwd,
            relativePath,
            failure: "changed_on_disk",
          }),
        );
      }
      files[relativePath] = contents;
      return Effect.succeed({ relativePath });
    },
  );
  answer(ctx.host, WS_METHODS.workspaceListFolders, () => ({
    folders: options.listedFolders ?? [],
  }));
  answer(ctx.host, WS_METHODS.filesystemGetMetadata, ({ paths }) => ({
    entries: paths.map((path) =>
      options.folders?.includes(path) === true ? { kind: "directory" as const } : null,
    ),
  }));
  // No worktree layout, so a worktree launch needs no approval.
  answer(ctx.host, WS_METHODS.workspaceLayoutCommands, () => ({ commands: [] }));
  const clones = subscription(ctx.host, WS_METHODS.subscribeProjectClones, () => [
    options.clones ?? [],
  ]);
  const worktreeSetups = subscription(
    ctx.host,
    WS_METHODS.subscribeWorktreeSetup,
    ({ threadId }) => [options.worktreeSetups?.[threadId] ?? null],
  );
  // `files` is the disk: a story writes to it as an agent would.
  return { searches, contentSearches, reads, writes, worktreeSetups, clones, files };
};

export type FakeWorkspace = ReturnType<typeof install>;
