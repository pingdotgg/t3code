import { type ProjectEntry, WS_METHODS } from "@t3tools/contracts";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import { WORKSPACE_FILES } from "../fixtures/ServerData.ts";
import type { ServerContext } from "./Context.ts";

/** The project's workspace on disk. */
export interface WorkspaceOptions {
  /** The files by path from the workspace root; `WORKSPACE_FILES` unless set. */
  readonly files?: Readonly<Record<string, string>>;
}

const byteLength = (contents: string) => new TextEncoder().encode(contents).length;

/** The folders above each file, as a listing shows them. */
const foldersOf = (paths: ReadonlyArray<string>) =>
  new Set(
    paths.flatMap((path) =>
      path
        .split("/")
        .slice(0, -1)
        .map((_, index, parts) => parts.slice(0, index + 1).join("/")),
    ),
  );

/**
 * The workspace as the server reads and writes it: searched by path and by contents, listed a
 * folder at a time, read and written by path. Every project shares the same files.
 */
export const install = (ctx: ServerContext, options: WorkspaceOptions = {}) => {
  const files = new Map(Object.entries(options.files ?? WORKSPACE_FILES));
  const entries = (): ReadonlyArray<ProjectEntry> => [
    ...[...foldersOf([...files.keys()])].map((path) => ({ path, kind: "directory" as const })),
    ...[...files.keys()].map((path) => ({ path, kind: "file" as const })),
  ];

  const searches = answer(ctx.host, WS_METHODS.projectsSearchEntries, ({ query, kind }) => {
    const q = query.trim().toLowerCase();
    return {
      entries: entries().filter(
        (entry) =>
          (kind === undefined || entry.kind === kind) &&
          (q.length === 0 || entry.path.toLowerCase().includes(q)),
      ),
      truncated: false,
    };
  });
  const listings = answer(ctx.host, WS_METHODS.projectsListEntries, ({ directoryPath }) => {
    const parent = directoryPath === undefined || directoryPath === "" ? "" : `${directoryPath}/`;
    return {
      entries: entries().filter(
        (entry) => entry.path.startsWith(parent) && !entry.path.slice(parent.length).includes("/"),
      ),
      truncated: false,
    };
  });
  const contentSearches = answer(
    ctx.host,
    WS_METHODS.projectsSearchContents,
    ({ query, caseSensitive }) => {
      const needle = caseSensitive ? query : query.toLowerCase();
      const matches = [...files.entries()].flatMap(([path, contents]) =>
        contents.split("\n").flatMap((line, index) => {
          const start = (caseSensitive ? line : line.toLowerCase()).indexOf(needle);
          return start < 0
            ? []
            : [
                {
                  path,
                  lineNumber: index + 1,
                  lineContent: line,
                  matchRanges: [{ start, end: start + needle.length }],
                },
              ];
        }),
      );
      return { matches, truncated: false };
    },
  );
  const reads = answer(ctx.host, WS_METHODS.projectsReadFile, ({ relativePath }) => {
    const contents = files.get(relativePath);
    return {
      relativePath,
      contents: contents ?? "",
      byteLength: byteLength(contents ?? ""),
      truncated: false,
      exists: contents !== undefined,
    };
  });
  const writes = answer(ctx.host, WS_METHODS.projectsWriteFile, ({ relativePath, contents }) => {
    files.set(relativePath, contents);
    return { relativePath };
  });
  // Absolute paths: a file is known by its path from any workspace root.
  answer(ctx.host, WS_METHODS.filesystemGetMetadata, ({ paths }) => {
    const folders = foldersOf([...files.keys()]);
    return {
      entries: paths.map((absolute) => {
        const file = [...files.entries()].find(([path]) => absolute.endsWith(`/${path}`));
        if (file !== undefined) return { kind: "file" as const, byteLength: byteLength(file[1]) };
        return [...folders].some((folder) => absolute.endsWith(`/${folder}`))
          ? { kind: "directory" as const }
          : null;
      }),
    };
  });
  answer(ctx.host, WS_METHODS.projectsListIgnoredFiles, () => ({ files: [], truncated: false }));
  answer(ctx.host, WS_METHODS.workspaceListFolders, () => ({ folders: [] }));
  // Projects declare no worktree layout, so a worktree launch needs no approval.
  answer(ctx.host, WS_METHODS.workspaceLayoutCommands, () => ({ commands: [] }));
  subscription(ctx.host, WS_METHODS.subscribeProjectClones, () => [[]]);

  return {
    searches,
    listings,
    contentSearches,
    reads,
    writes,
    /** A file's contents as the server holds them now. */
    file: (path: string) => files.get(path),
  };
};

export type FakeWorkspace = ReturnType<typeof install>;
