import {
  type EditorId,
  ORCHESTRATION_V2_WS_METHODS,
  ReviewDiffChangeType,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { UiSchema } from "@effect/ui";

import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";

import { type PatchFile, splitPatchByFile } from "../components/panel/patch.ts";
import { failureReason } from "../lib/failureReason.ts";
import * as T3Rpc from "./T3Rpc.ts";

export const WorkspaceEntry = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["file", "directory"]),
  ignored: Schema.Boolean,
});
export type WorkspaceEntry = typeof WorkspaceEntry.Type;

export const WorkspaceEntryList = Schema.Struct({
  entries: Schema.Array(WorkspaceEntry),
  truncated: Schema.Boolean,
});
export type WorkspaceEntryList = typeof WorkspaceEntryList.Type;

export const WorkspaceFileContents = Schema.Struct({
  relativePath: Schema.String,
  contents: Schema.String,
  byteLength: Schema.Number,
  truncated: Schema.Boolean,
  binary: Schema.Boolean,
});
export type WorkspaceFileContents = typeof WorkspaceFileContents.Type;

export const TerminalStreamEvent = UiSchema.TaggedEnum({
  /** A snapshot or restart: replaces the history. */
  Reset: { history: Schema.String, running: Schema.Boolean },
  Output: { data: Schema.String },
  Exited: { exitCode: Schema.NullOr(Schema.Number) },
  Closed: {},
  Failed: { message: Schema.String },
  Cleared: {},
  Activity: { label: Schema.String, running: Schema.Boolean },
});
export type TerminalStreamEvent = typeof TerminalStreamEvent.Type;

export interface GitDiff {
  readonly files: ReadonlyArray<PatchFile>;
  readonly truncated: boolean;
  /** The server sent the file list without patches; each is read with `getGitDiffFilePatch`. */
  readonly patchesDeferred: boolean;
  /** The files and their counts came from the server's full stat list, not the patch. */
  readonly fileStats: boolean;
  readonly baseRef: string | null;
  readonly headRef: string | null;
  /** Branch-range only, so a file's patch reuses the preview's merge base. */
  readonly mergeBase: string | null;
  /** Set for tracked changes only: the token reads the untracked files on top ("" reads all again). */
  readonly completionToken: string | null;
}

export type GitDiffSource = "working-tree" | "branch-range" | "commit";

export const BranchCommit = Schema.Struct({
  sha: Schema.String,
  subject: Schema.String,
  committedAt: Schema.String,
});
export type BranchCommit = typeof BranchCommit.Type;

const REVIEW_CHANGE_TYPES: Readonly<Record<string, string>> = {
  new: "added",
  deleted: "deleted",
  change: "modified",
  "rename-pure": "renamed",
  "rename-changed": "renamed",
};

export class FilesRequestError extends Schema.TaggedError<FilesRequestError>()(
  "FilesRequestError",
  {
    operation: Schema.Literals([
      "listEntries",
      "searchEntries",
      "readFile",
      "openInEditor",
      "getGitDiff",
      "getGitDiffFilePatch",
      "getDiffFileContents",
      "listBranchCommits",
      "writeFile",
      "createFileUrl",
      "getTurnDiff",
      "terminalAttach",
      "terminalWrite",
      "terminalClose",
      "terminalClear",
      "terminalResize",
    ]),
    /** The workspace path, or the thread or terminal, the request was for. */
    target: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Files request '${this.operation}' failed for ${this.target}.`;
  }
}

/** The comparison a file's patch was read from no longer has that source. */
class GitDiffSourceMissingError extends Schema.TaggedError<GitDiffSourceMissingError>()(
  "GitDiffSourceMissingError",
  { path: Schema.String },
) {
  override get message(): string {
    return "Diff no longer available. Refresh the comparison.";
  }
}

class FilePatchMissingError extends Schema.TaggedError<FilePatchMissingError>()(
  "FilePatchMissingError",
  { path: Schema.String },
) {
  override get message(): string {
    return "No patch available for this file.";
  }
}

export const FilePatchError = Schema.Union([
  FilesRequestError,
  GitDiffSourceMissingError,
  FilePatchMissingError,
]);
type FilePatchError = typeof FilePatchError.Type;

/** What the files and diff panels show for a failure: the server's reason, or the fixed text. */
export const filesErrorText = (error: FilePatchError): string =>
  error._tag === "FilesRequestError" ? failureReason(error.cause) : error.message;

export class FilesApi extends Context.Service<
  FilesApi,
  {
    readonly listEntries: (input: {
      readonly cwd: string;
      readonly directoryPath: string;
    }) => Effect.Effect<WorkspaceEntryList, FilesRequestError>;
    readonly searchEntries: (input: {
      readonly cwd: string;
      readonly query: string;
    }) => Effect.Effect<WorkspaceEntryList, FilesRequestError>;
    readonly readFile: (input: {
      readonly cwd: string;
      readonly relativePath: string;
    }) => Effect.Effect<WorkspaceFileContents, FilesRequestError>;
    /** Opens an exact path, optionally at a line, in the user's editor. */
    readonly openInEditor: (input: {
      readonly path: string;
      readonly editor: EditorId;
      readonly line?: number;
      readonly projectRoot?: string;
      /** With the file-manager editor, selects the file in its folder. */
      readonly reveal?: boolean;
    }) => Effect.Effect<void, FilesRequestError>;
    readonly getGitDiff: (input: {
      readonly cwd: string;
      readonly source: GitDiffSource;
      readonly ignoreWhitespace: boolean;
      /** Branch-range base; the server's default base when empty. */
      readonly baseRef?: string;
      readonly commitSha?: string;
      /** Reads tracked changes first, as a big worktree's untracked files take longest. */
      readonly trackedOnly?: boolean;
      readonly completionToken?: string;
    }) => Effect.Effect<GitDiff, FilesRequestError>;
    /** One file's patch from a deferred or truncated git diff. */
    readonly getGitDiffFilePatch: (input: {
      readonly cwd: string;
      readonly source: GitDiffSource;
      readonly ignoreWhitespace: boolean;
      readonly baseRef?: string;
      readonly commitSha?: string;
      readonly mergeBase?: string;
      readonly file: {
        readonly path: string;
        readonly previousPath: string | null;
        readonly reviewChangeType?: string;
      };
    }) => Effect.Effect<{ readonly diffStr: string; readonly truncated: boolean }, FilePatchError>;
    /** Both sides of one changed file, so a diff can expand its unchanged lines. */
    readonly getDiffFileContents: (input: {
      readonly cwd: string;
      readonly source: GitDiffSource;
      readonly changeType: string;
      readonly baseRef: string | null;
      readonly headRef: string | null;
      readonly oldPath: string;
      readonly newPath: string;
    }) => Effect.Effect<
      { readonly oldContents: string; readonly newContents: string },
      FilesRequestError
    >;
    readonly listBranchCommits: (input: {
      readonly cwd: string;
      readonly baseRef?: string;
    }) => Effect.Effect<
      { readonly commits: ReadonlyArray<BranchCommit>; readonly truncated: boolean },
      FilesRequestError
    >;
    readonly writeFile: (input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly contents: string;
    }) => Effect.Effect<void, FilesRequestError>;
    /** A same-origin signed URL for a workspace file, for image, media and PDF previews. */
    readonly createFileUrl: (input: {
      /** Null for a draft's workspace, before the thread exists. */
      readonly threadId: ThreadId | null;
      readonly cwd: string;
      readonly relativePath: string;
      /**
       * A download URL, which serves any file type; the default preview URL serves only browser
       * documents and images (apps/web fetches large text this way).
       */
      readonly download?: boolean | undefined;
    }) => Effect.Effect<string, FilesRequestError>;
    /** Checkpoint diff between two turn counts of a thread. */
    readonly getTurnDiff: (input: {
      readonly threadId: ThreadId;
      readonly fromTurnCount: number;
      readonly toTurnCount: number;
      readonly ignoreWhitespace: boolean;
    }) => Effect.Effect<ReadonlyArray<PatchFile>, FilesRequestError>;
    readonly terminalAttach: (input: {
      readonly threadId: ThreadId;
      readonly terminalId: string;
      readonly cwd: string;
      readonly cols: number;
      readonly rows: number;
    }) => Stream.Stream<TerminalStreamEvent, FilesRequestError>;
    readonly terminalWrite: (input: {
      readonly threadId: ThreadId;
      readonly terminalId: string;
      readonly data: string;
    }) => Effect.Effect<void, FilesRequestError>;
    readonly terminalClose: (input: {
      readonly threadId: ThreadId;
      readonly terminalId: string;
    }) => Effect.Effect<void, FilesRequestError>;
    readonly terminalClear: (input: {
      readonly threadId: ThreadId;
      readonly terminalId: string;
    }) => Effect.Effect<void, FilesRequestError>;
    readonly terminalResize: (input: {
      readonly threadId: ThreadId;
      readonly terminalId: string;
      readonly cols: number;
      readonly rows: number;
    }) => Effect.Effect<void, FilesRequestError>;
  }
>()("@t3tools/web-effect/services/FilesApi") {}

const SEARCH_LIMIT = 200;
const isReviewDiffChangeType = Schema.is(ReviewDiffChangeType);

const toEntryList = (result: {
  readonly entries: ReadonlyArray<{
    readonly path: string;
    readonly kind: "file" | "directory";
    readonly ignored?: boolean | undefined;
  }>;
  readonly truncated: boolean;
}): WorkspaceEntryList => ({
  entries: result.entries.map((entry) => ({
    path: entry.path.replace(/\/$/, ""),
    kind: entry.kind,
    ignored: entry.ignored === true,
  })),
  truncated: result.truncated,
});

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const client = rpc.client;
  const request = <A, E>(
    operation: FilesRequestError["operation"],
    target: string,
    run: (c: WsRpcProtocolClient) => Effect.Effect<A, E>,
  ) =>
    client.pipe(
      Effect.flatMap(run),
      Effect.mapError((cause) => new FilesRequestError({ operation, target, cause })),
    );

  const listEntries: FilesApi["Service"]["listEntries"] = Effect.fn("FilesApi.listEntries")(
    function* ({ cwd, directoryPath }) {
      // An omitted directoryPath asks for a recursive listing; "" is the root's own entries.
      const result = yield* request("listEntries", directoryPath, (c) =>
        c[WS_METHODS.projectsListEntries]({ cwd, directoryPath }),
      );
      return toEntryList(result);
    },
  );

  const searchEntries: FilesApi["Service"]["searchEntries"] = Effect.fn("FilesApi.searchEntries")(
    function* ({ cwd, query }) {
      const result = yield* request("searchEntries", cwd, (c) =>
        c[WS_METHODS.projectsSearchEntries]({
          cwd,
          query: query.trim().slice(0, 256),
          limit: SEARCH_LIMIT,
        }),
      );
      return toEntryList(result);
    },
  );

  const readFile: FilesApi["Service"]["readFile"] = Effect.fn("FilesApi.readFile")(function* ({
    cwd,
    relativePath,
  }) {
    return yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.projectsReadFile]({ cwd, relativePath })),
      Effect.map((result): WorkspaceFileContents => ({
        relativePath: result.relativePath,
        contents: result.contents,
        byteLength: result.byteLength,
        truncated: result.truncated,
        binary: false,
      })),
      Effect.catch((error) =>
        typeof error === "object" &&
        error !== null &&
        "failure" in error &&
        error.failure === "binary_file"
          ? Effect.succeed<WorkspaceFileContents>({
              relativePath,
              contents: "",
              byteLength: 0,
              truncated: false,
              binary: true,
            })
          : Effect.fail(
              new FilesRequestError({ operation: "readFile", target: relativePath, cause: error }),
            ),
      ),
    );
  });

  const openInEditor: FilesApi["Service"]["openInEditor"] = Effect.fn("FilesApi.openInEditor")(
    function* ({ path, editor, line, projectRoot, reveal }) {
      yield* request("openInEditor", path, (c) =>
        c[WS_METHODS.shellOpenInEditor]({
          cwd: path,
          editor,
          position: line !== undefined && line > 0 ? { line } : {},
          ...(projectRoot ? { projectRoot } : {}),
          ...(reveal ? { reveal: true } : {}),
        }),
      );
    },
  );

  const getGitDiff: FilesApi["Service"]["getGitDiff"] = Effect.fn("FilesApi.getGitDiff")(
    function* ({
      cwd,
      source,
      ignoreWhitespace,
      baseRef,
      commitSha,
      trackedOnly,
      completionToken,
    }) {
      const result = yield* request("getGitDiff", cwd, (c) =>
        c[WS_METHODS.reviewGetDiffPreview]({
          cwd,
          ...(source === "commit" ? {} : { sourceKind: source }),
          ...(ignoreWhitespace ? { ignoreWhitespace: true } : {}),
          ...(baseRef ? { baseRef } : {}),
          ...(commitSha ? { commitSha } : {}),
          // The file list alone, as apps/web's panel asks: each patch is read as its file shows.
          metadataOnly: true,
          ...(trackedOnly && source !== "commit" ? { trackedOnly: true } : {}),
          ...(completionToken ? { completionToken } : {}),
        }),
      );
      // Older servers ignore trackedOnly and answer with the complete preview.
      const pending = result.incomplete === true ? (result.completionToken ?? "") : null;
      const preview = result.sources.find((s) => s.kind === source) ?? result.sources[0];
      if (!preview) {
        return {
          files: [],
          truncated: false,
          patchesDeferred: false,
          fileStats: false,
          baseRef: null,
          headRef: null,
          mergeBase: null,
          completionToken: pending,
        };
      }
      const patches = splitPatchByFile(preview.diff);
      const byPath = new Map(patches.map((patch) => [patch.path, patch]));
      const files =
        preview.files && preview.files.length > 0
          ? preview.files.map((stat): PatchFile => ({
              path: stat.path,
              previousPath: stat.previousPath,
              changeType:
                (stat.changeType ? REVIEW_CHANGE_TYPES[stat.changeType] : undefined) ??
                byPath.get(stat.path)?.changeType ??
                "modified",
              additions: stat.additions,
              deletions: stat.deletions,
              diffStr: byPath.get(stat.path)?.diffStr ?? "",
              ...(stat.changeType ? { reviewChangeType: stat.changeType } : {}),
            }))
          : patches;
      return {
        files,
        truncated: preview.truncated,
        patchesDeferred: preview.patchesDeferred === true,
        fileStats: preview.files !== undefined,
        baseRef: preview.baseRef,
        headRef: preview.headRef,
        mergeBase: preview.mergeBase ?? null,
        completionToken: pending,
      };
    },
  );

  // A big diff's files load as they scroll into view; this keeps a burst from flooding git.
  const patchReads = yield* Semaphore.make(4);
  const getGitDiffFilePatch: FilesApi["Service"]["getGitDiffFilePatch"] = Effect.fn(
    "FilesApi.getGitDiffFilePatch",
  )(function* ({ cwd, source, ignoreWhitespace, baseRef, commitSha, mergeBase, file }) {
    const result = yield* request("getGitDiffFilePatch", file.path, (c) =>
      c[WS_METHODS.reviewGetDiffPreview]({
        cwd,
        ...(baseRef ? { baseRef } : {}),
        ...(commitSha ? { commitSha } : {}),
        ...(mergeBase ? { mergeBase } : {}),
        ignoreWhitespace,
        file: {
          path: file.path,
          previousPath: file.previousPath,
          ...(file.reviewChangeType && isReviewDiffChangeType(file.reviewChangeType)
            ? { changeType: file.reviewChangeType }
            : {}),
          sourceKind: source,
        },
      }),
    ).pipe(patchReads.withPermit);
    const preview = result.sources.find((s) => s.kind === source);
    if (!preview) return yield* new GitDiffSourceMissingError({ path: file.path });
    const patch = splitPatchByFile(preview.diff).find((candidate) => candidate.path === file.path);
    if (!patch) return yield* new FilePatchMissingError({ path: file.path });
    return { diffStr: patch.diffStr, truncated: preview.truncated };
  });

  const getTurnDiff: FilesApi["Service"]["getTurnDiff"] = Effect.fn("FilesApi.getTurnDiff")(
    function* ({ threadId, fromTurnCount, toTurnCount, ignoreWhitespace }) {
      const result = yield* request("getTurnDiff", threadId, (c) =>
        c[ORCHESTRATION_V2_WS_METHODS.getTurnDiff]({
          threadId: threadId,
          fromTurnCount,
          toTurnCount,
          ...(ignoreWhitespace ? { ignoreWhitespace: true } : {}),
        }),
      );
      const repositories = (result.repositories ?? []).flatMap((repository) =>
        splitPatchByFile(repository.diff).map((file) => ({
          ...file,
          path: `${repository.name}/${file.path}`,
          repository: repository.name,
        })),
      );
      return [...splitPatchByFile(result.diff), ...repositories];
    },
  );

  const getDiffFileContents: FilesApi["Service"]["getDiffFileContents"] = Effect.fn(
    "FilesApi.getDiffFileContents",
  )(function* ({ cwd, source, changeType, baseRef, headRef, oldPath, newPath }) {
    const reviewChangeType = isReviewDiffChangeType(changeType) ? changeType : "change";
    return yield* request("getDiffFileContents", newPath, (c) =>
      c[WS_METHODS.reviewGetDiffFileContents]({
        cwd,
        sourceKind: source,
        changeType: reviewChangeType,
        baseRef,
        headRef,
        oldPath,
        newPath,
      }),
    );
  });

  const listBranchCommits: FilesApi["Service"]["listBranchCommits"] = Effect.fn(
    "FilesApi.listBranchCommits",
  )(function* ({ cwd, baseRef }) {
    return yield* request("listBranchCommits", cwd, (c) =>
      c[WS_METHODS.reviewGetBranchCommits]({ cwd, ...(baseRef ? { baseRef } : {}) }),
    );
  });

  const writeFile: FilesApi["Service"]["writeFile"] = Effect.fn("FilesApi.writeFile")(
    function* (input) {
      yield* request("writeFile", input.relativePath, (c) =>
        c[WS_METHODS.projectsWriteFile](input),
      );
    },
  );

  const createFileUrl: FilesApi["Service"]["createFileUrl"] = Effect.fn("FilesApi.createFileUrl")(
    function* ({ threadId, cwd, relativePath, download }) {
      const result = yield* request("createFileUrl", relativePath, (c) =>
        c[WS_METHODS.assetsCreateUrl]({
          resource:
            threadId === null
              ? {
                  _tag: "draft-workspace-file",
                  cwd,
                  path: relativePath,
                  ...(download === true ? { disposition: "attachment" as const } : {}),
                }
              : download === true
                ? { _tag: "media-file", threadId, path: relativePath, disposition: "attachment" }
                : { _tag: "workspace-file", threadId, path: relativePath },
        }),
      );
      return result.relativeUrl;
    },
  );

  const terminalAttach: FilesApi["Service"]["terminalAttach"] = ({
    threadId,
    terminalId,
    cwd,
    cols,
    rows,
  }) =>
    Stream.unwrap(
      Effect.map(client, (c) =>
        c[WS_METHODS.terminalAttach]({
          threadId,
          terminalId,
          cwd,
          cols,
          rows,
          restartIfNotRunning: true,
        }).pipe(
          Stream.map((event): TerminalStreamEvent => {
            switch (event.type) {
              case "snapshot":
              case "restarted":
                return TerminalStreamEvent.Reset({
                  history: event.snapshot.history,
                  running:
                    event.snapshot.status === "running" || event.snapshot.status === "starting",
                });
              case "output":
                return TerminalStreamEvent.Output({ data: event.data });
              case "exited":
                return TerminalStreamEvent.Exited({ exitCode: event.exitCode });
              case "closed":
                return TerminalStreamEvent.Closed();
              case "error":
                return TerminalStreamEvent.Failed({ message: event.message });
              case "cleared":
                return TerminalStreamEvent.Cleared();
              case "activity":
                return TerminalStreamEvent.Activity({
                  label: event.label,
                  running: event.hasRunningSubprocess,
                });
            }
          }),
        ),
      ),
    ).pipe(
      Stream.mapError(
        (cause) =>
          new FilesRequestError({ operation: "terminalAttach", target: terminalId, cause }),
      ),
    );

  const terminalWrite: FilesApi["Service"]["terminalWrite"] = Effect.fn("FilesApi.terminalWrite")(
    function* ({ threadId, terminalId, data }) {
      yield* request("terminalWrite", terminalId, (c) =>
        c[WS_METHODS.terminalWrite]({ threadId, terminalId, data }),
      );
    },
  );

  const terminalClose: FilesApi["Service"]["terminalClose"] = Effect.fn("FilesApi.terminalClose")(
    function* ({ threadId, terminalId }) {
      yield* request("terminalClose", terminalId, (c) =>
        c[WS_METHODS.terminalClose]({
          threadId: threadId,
          terminalId,
          deleteHistory: true,
        }),
      );
    },
  );

  const terminalClear: FilesApi["Service"]["terminalClear"] = Effect.fn("FilesApi.terminalClear")(
    function* ({ threadId, terminalId }) {
      yield* request("terminalClear", terminalId, (c) =>
        c[WS_METHODS.terminalClear]({ threadId, terminalId }),
      );
    },
  );

  const terminalResize: FilesApi["Service"]["terminalResize"] = Effect.fn(
    "FilesApi.terminalResize",
  )(function* ({ threadId, terminalId, cols, rows }) {
    yield* request("terminalResize", terminalId, (c) =>
      c[WS_METHODS.terminalResize]({ threadId, terminalId, cols, rows }),
    );
  });

  return {
    listEntries,
    searchEntries,
    readFile,
    openInEditor,
    getGitDiff,
    getGitDiffFilePatch,
    getDiffFileContents,
    listBranchCommits,
    writeFile,
    createFileUrl,
    getTurnDiff,
    terminalAttach,
    terminalWrite,
    terminalClose,
    terminalClear,
    terminalResize,
  };
});

export const layer = Layer.effect(FilesApi, make);

const MEMORY_FILES: Readonly<Record<string, string>> = {
  "README.md":
    "# codething-mvp\n\nA minimal GUI for coding agents.\n\n## Getting started\n\nRun `vp i` and then `vp run dev`.\n",
  "package.json": '{\n  "name": "codething-mvp",\n  "private": true\n}\n',
  "src/math.ts":
    "export function sum(a: number, b: number) {\n  return a + b;\n}\n\nexport function clamp(n: number, min: number, max: number) {\n  return Math.min(Math.max(n, min), max);\n}\n",
  "src/index.ts": 'import { sum } from "./math.ts";\n\nconsole.log(sum(1, 2));\n',
  "apps/web-effect/src/components/App.ts": "export const App = null;\n",
  "apps/web-effect/src/components/UsageView.ts": "export const UsageView = null;\n",
  "assets/logo.png": "",
};

const memoryEntries = (): ReadonlyArray<WorkspaceEntry> => {
  const directories = new Set<string>();
  for (const path of Object.keys(MEMORY_FILES)) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      directories.add(parts.slice(0, index).join("/"));
    }
  }
  return [
    ...[...directories].map((path): WorkspaceEntry => ({
      path,
      kind: "directory",
      ignored: false,
    })),
    ...Object.keys(MEMORY_FILES).map((path): WorkspaceEntry => ({
      path,
      kind: "file",
      ignored: false,
    })),
  ];
};

const parentOf = (path: string) => {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
};

const MEMORY_WORKING_TREE = splitPatchByFile(
  "diff --git a/src/math.ts b/src/math.ts\n--- a/src/math.ts\n+++ b/src/math.ts\n@@ -1,3 +1,6 @@\n export function sum(a: number, b: number) {\n-  return a + b;\n+  return a + b;\n }\n+\n+export function clamp(n: number, min: number, max: number) {\n+  return Math.min(Math.max(n, min), max);\n+}\n",
);

const MEMORY_BRANCH = splitPatchByFile(
  "diff --git a/apps/web-effect/src/components/UsageView.ts b/apps/web-effect/src/components/UsageView.ts\nnew file mode 100644\n--- /dev/null\n+++ b/apps/web-effect/src/components/UsageView.ts\n@@ -0,0 +1,1 @@\n+export const UsageView = null;\ndiff --git a/src/math.test.ts b/src/math.test.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/math.test.ts\n@@ -0,0 +1,1 @@\n+it('sums', () => {});\n",
);

// Each layer gets its own copy, so a test's saved edits stay in that test.
export const layerMemory = Layer.sync(FilesApi, () => {
  const contentsByPath: Record<string, string> = { ...MEMORY_FILES };
  return {
    listEntries: Effect.fn("FilesApiMemory.listEntries")(({ directoryPath }) =>
      Effect.succeed({
        entries: memoryEntries().filter((entry) => parentOf(entry.path) === directoryPath),
        truncated: false,
      }),
    ),
    searchEntries: Effect.fn("FilesApiMemory.searchEntries")(({ query }) => {
      const needle = query.trim().toLowerCase();
      return Effect.succeed({
        entries: memoryEntries().filter((entry) => entry.path.toLowerCase().includes(needle)),
        truncated: false,
      });
    }),
    readFile: Effect.fn("FilesApiMemory.readFile")(function* ({ relativePath }) {
      const contents = contentsByPath[relativePath];
      if (contents === undefined) {
        return yield* new FilesRequestError({
          operation: "readFile",
          target: relativePath,
          cause: new Error(`File not found: ${relativePath}`),
        });
      }
      return {
        relativePath,
        contents,
        byteLength: contents.length,
        truncated: false,
        binary: relativePath.endsWith(".png"),
      };
    }),
    openInEditor: Effect.fn("FilesApiMemory.openInEditor")(() => Effect.void),
    getGitDiff: Effect.fn("FilesApiMemory.getGitDiff")(({ source }) =>
      Effect.succeed({
        files:
          source === "working-tree" || source === "commit" ? MEMORY_WORKING_TREE : MEMORY_BRANCH,
        truncated: false,
        patchesDeferred: false,
        fileStats: false,
        baseRef: source === "branch-range" ? "main" : null,
        headRef: source === "branch-range" ? "feat/effect-ui" : null,
        mergeBase: null,
        completionToken: null,
      }),
    ),
    getGitDiffFilePatch: Effect.fn("FilesApiMemory.getGitDiffFilePatch")(function* ({ file }) {
      const patch = [...MEMORY_WORKING_TREE, ...MEMORY_BRANCH].find(
        (candidate) => candidate.path === file.path,
      );
      if (!patch) return yield* new FilePatchMissingError({ path: file.path });
      return { diffStr: patch.diffStr, truncated: false };
    }),
    getDiffFileContents: Effect.fn("FilesApiMemory.getDiffFileContents")(({ newPath }) =>
      Effect.succeed({ oldContents: "", newContents: contentsByPath[newPath] ?? "" }),
    ),
    listBranchCommits: Effect.fn("FilesApiMemory.listBranchCommits")(() =>
      Effect.succeed({
        commits: [
          {
            sha: "a1b2c3d4e5f6a7b8c9d0",
            subject: "Add usage view",
            committedAt: "2026-11-26T10:00:00.000Z",
          },
        ],
        truncated: false,
      }),
    ),
    writeFile: Effect.fn("FilesApiMemory.writeFile")(({ relativePath, contents }) =>
      Effect.sync(() => {
        contentsByPath[relativePath] = contents;
      }),
    ),
    createFileUrl: Effect.fn("FilesApiMemory.createFileUrl")(({ relativePath }) =>
      Effect.succeed(`/api/assets/memory/${encodeURIComponent(relativePath)}`),
    ),
    getTurnDiff: Effect.fn("FilesApiMemory.getTurnDiff")(({ toTurnCount }) =>
      Effect.succeed(toTurnCount > 0 ? MEMORY_WORKING_TREE : []),
    ),
    terminalAttach: () =>
      Stream.make(
        TerminalStreamEvent.Reset({ history: "$ echo ready\r\nready\r\n$ ", running: true }),
      ),
    terminalWrite: Effect.fn("FilesApiMemory.terminalWrite")(() => Effect.void),
    terminalClose: Effect.fn("FilesApiMemory.terminalClose")(() => Effect.void),
    terminalClear: Effect.fn("FilesApiMemory.terminalClear")(() => Effect.void),
    terminalResize: Effect.fn("FilesApiMemory.terminalResize")(() => Effect.void),
  };
});
