import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  type TerminalMetadataStreamEvent,
  type TerminalSessionSnapshot,
  type TerminalWriteInput,
} from "@t3tools/contracts/terminal";
import { type EditorId } from "@t3tools/contracts/editor";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ReviewDiffChangeType } from "@t3tools/contracts/review";
import { TaskFolder, WorkspaceFolder } from "@t3tools/contracts/workspaceFolders";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as UiSchema from "effect/ui/UiSchema";

import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { reviewFileGroupSize } from "@t3tools/client-runtime/state/review";

import { PatchFile, splitPatchByFile } from "../domain/patch.ts";
import { failureReason } from "../lib/failureReason.ts";
import * as ServerConfig from "./ServerConfig.ts";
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

/** A tracked repository a turn changed: its files' `repository` names it by `repositoryPath`. */
export const TurnDiffRepository = Schema.Struct({
  repositoryPath: Schema.String,
  name: Schema.String,
  /** The repository folder from the thread's folder, `/`-separated; may start with `../`. */
  relativePath: Schema.String,
});
export type TurnDiffRepository = typeof TurnDiffRepository.Type;

/**
 * A checkpoint diff as apps/web reads it: the thread folder's files, then each repository's named
 * from the thread's folder. `raw` is every patch's text, shown as is when none of it parses.
 */
export const TurnDiff = Schema.Struct({
  files: Schema.Array(PatchFile),
  raw: Schema.String,
  repositories: Schema.Array(TurnDiffRepository),
});
export type TurnDiff = typeof TurnDiff.Type;

/** What a thread's Git scopes can read besides its folder: a task folder's or the project's repositories. */
export const ReachableRepositories = Schema.Struct({
  taskFolder: Schema.NullOr(TaskFolder),
  folders: Schema.NullOr(Schema.Array(WorkspaceFolder)),
});
export type ReachableRepositories = typeof ReachableRepositories.Type;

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
      "pathKinds",
      "readFile",
      "openInEditor",
      "getGitDiff",
      "getGitDiffFilePatch",
      "getDiffFileContents",
      "listBranchCommits",
      "writeFile",
      "createFileUrl",
      "getTurnDiff",
      "listFolders",
      "taskFolder",
      "terminalAttach",
      "terminalWrite",
      "terminalClose",
      "terminalClear",
      "terminalResize",
      "terminalMetadata",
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

export class FilePatchMissingError extends Schema.TaggedError<FilePatchMissingError>()(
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
      readonly kind?: "file" | "directory";
      readonly limit?: number;
    }) => Effect.Effect<WorkspaceEntryList, FilesRequestError>;
    /** What each absolute path is on the host, in order; null where it is missing or unreadable. */
    readonly pathKinds: (
      paths: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<"file" | "directory" | "other" | null>, FilesRequestError>;
    readonly readFile: (input: {
      readonly cwd: string;
      readonly relativePath: string;
      /** The exact bytes, base64-encoded; a server without `base64FileTransfer` ignores it. */
      readonly encoding?: "base64";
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
        /** The lines the file list counts for it, which size a read of several files. */
        readonly additions?: number;
        readonly deletions?: number;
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
      /** Texts the write may replace; any other text on disk fails it with `changed_on_disk`. */
      readonly ifRevisions?: ReadonlyArray<string>;
      /** `contents` are exact bytes, as a read with this encoding returns them. */
      readonly encoding?: "base64";
    }) => Effect.Effect<void, FilesRequestError>;
    /** The environment's signed URL for a workspace file, for image, media and PDF previews. */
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
    /**
     * apps/web's WorkspaceImagePreview URL: a thread's image is host-only, and comes with the
     * file's revision, which changes only when the file does.
     */
    readonly createImageUrl: (input: {
      readonly threadId: ThreadId | null;
      readonly cwd: string;
      readonly relativePath: string;
    }) => Effect.Effect<
      { readonly url: string; readonly fileRevision: string | null },
      FilesRequestError
    >;
    /** Checkpoint diff between two turn counts of a thread. */
    readonly getTurnDiff: (input: {
      readonly threadId: ThreadId;
      readonly fromTurnCount: number;
      readonly toTurnCount: number;
      readonly ignoreWhitespace: boolean;
    }) => Effect.Effect<TurnDiff, FilesRequestError>;
    /** A project's tracked folders as they are on disk now. */
    readonly listFolders: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<ReadonlyArray<WorkspaceFolder>, FilesRequestError>;
    /** The task folder a worktree thread works in, with each repository's worktree; null for one checkout. */
    readonly taskFolder: (input: {
      readonly worktreePath: string;
    }) => Effect.Effect<TaskFolder | null, FilesRequestError>;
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
      /** A split write's place in its sequence (`plainWrite` or `bracketedPaste`). */
      readonly framing?: Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite">;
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
    /** Every terminal the server knows, as apps/web's metadata feed; it reconnects with the socket. */
    readonly terminalMetadata: Stream.Stream<TerminalMetadataStreamEvent, FilesRequestError>;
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

type FilePatchInput = Parameters<FilesApi["Service"]["getGitDiffFilePatch"]>[0];

class FilePatchRead extends Request.Class<
  { readonly input: FilePatchInput },
  { readonly diffStr: string; readonly truncated: boolean },
  FilePatchError
> {}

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
    function* ({ cwd, query, kind, limit }) {
      const result = yield* request("searchEntries", cwd, (c) =>
        c[WS_METHODS.projectsSearchEntries]({
          cwd,
          query: query.trim().slice(0, 256),
          limit: limit ?? SEARCH_LIMIT,
          ...(kind === undefined ? {} : { kind }),
        }),
      );
      return toEntryList(result);
    },
  );

  const pathKinds: FilesApi["Service"]["pathKinds"] = Effect.fn("FilesApi.pathKinds")(
    function* (paths) {
      const result = yield* request("pathKinds", paths[0] ?? "", (c) =>
        c[WS_METHODS.filesystemGetMetadata]({ paths: [...paths] }),
      );
      return result.entries.map((entry) => entry?.kind ?? null);
    },
  );

  const readFile: FilesApi["Service"]["readFile"] = Effect.fn("FilesApi.readFile")(function* ({
    cwd,
    relativePath,
    encoding,
  }) {
    return yield* client.pipe(
      Effect.flatMap((c) =>
        c[WS_METHODS.projectsReadFile]({ cwd, relativePath, ...(encoding ? { encoding } : {}) }),
      ),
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
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  // apps/web reviewFileGroups: a server that reads several files at once, for about one's cost.
  const readsGroups = Option.match(serverConfig, {
    onNone: () => Effect.succeed(false),
    onSome: ({ config }) =>
      Stream.runHead(config).pipe(
        Effect.map(
          (current) =>
            Option.getOrUndefined(current)?.environment.capabilities.reviewFileGroups === true,
        ),
      ),
  });
  const fileInput = (source: GitDiffSource, file: FilePatchInput["file"]) => ({
    path: file.path,
    previousPath: file.previousPath,
    ...(file.reviewChangeType && isReviewDiffChangeType(file.reviewChangeType)
      ? { changeType: file.reviewChangeType }
      : {}),
    sourceKind: source,
  });
  const readPreview = (
    { cwd, ignoreWhitespace, baseRef, commitSha, mergeBase }: FilePatchInput,
    target: string,
    files:
      | { readonly file: ReturnType<typeof fileInput> }
      | { readonly files: ReadonlyArray<ReturnType<typeof fileInput>> },
  ) =>
    request("getGitDiffFilePatch", target, (c) =>
      c[WS_METHODS.reviewGetDiffPreview]({
        cwd,
        ...(baseRef ? { baseRef } : {}),
        ...(commitSha ? { commitSha } : {}),
        ...(mergeBase ? { mergeBase } : {}),
        ignoreWhitespace,
        ...files,
      }),
    ).pipe(patchReads.withPermit);
  const readOne = Effect.fnUntraced(function* (input: FilePatchInput) {
    const { source, file } = input;
    const result = yield* readPreview(input, file.path, { file: fileInput(source, file) });
    const preview = result.sources.find((s) => s.kind === source);
    if (!preview) return yield* new GitDiffSourceMissingError({ path: file.path });
    const patch = splitPatchByFile(preview.diff).find((candidate) => candidate.path === file.path);
    if (!patch) return yield* new FilePatchMissingError({ path: file.path });
    return { diffStr: patch.diffStr, truncated: preview.truncated };
  });
  // apps/web's review patch reads: files asked for together share one read. What an answer
  // leaves out goes into the next one, or alone once a read gives none.
  const patchResolver = RequestResolver.makeWith<FilePatchRead>({
    batchKey: () => "patches",
    delay: Effect.yieldNow,
    collectWhile: () => true,
    runAll: Effect.fnUntraced(function* (entries) {
      const groups = entries.length > 1 && (yield* readsGroups);
      // A rename can take Git three times as long, so the other files do not wait for one.
      const comparisons = Arr.groupBy(entries, ({ request: { input } }) =>
        JSON.stringify([
          input.cwd,
          input.source,
          input.ignoreWhitespace,
          input.baseRef ?? "",
          input.commitSha ?? "",
          input.mergeBase ?? "",
          input.file.previousPath !== null,
        ]),
      );
      yield* Effect.forEach(
        Object.values(comparisons).flatMap((same) =>
          Arr.chop(same, (rest) =>
            Arr.splitAtNonEmpty(
              rest,
              groups
                ? reviewFileGroupSize(
                    rest.map(({ request: { input } }) => ({
                      additions: input.file.additions ?? 0,
                      deletions: input.file.deletions ?? 0,
                    })),
                  )
                : 1,
            ),
          ),
        ),
        Effect.fnUntraced(function* (group) {
          let rest: ReadonlyArray<(typeof group)[number]> = group;
          while (rest.length > 1) {
            const first = group[0].request.input;
            const sources = yield* readPreview(first, first.cwd, {
              files: rest.map(({ request: { input } }) => fileInput(input.source, input.file)),
            }).pipe(
              Effect.map((result) => result.sources),
              Effect.orElseSucceed(() => []),
            );
            const left: Array<(typeof group)[number]> = [];
            for (const entry of rest) {
              const { source, file } = entry.request.input;
              const answer = sources.find(
                (candidate) =>
                  candidate.kind === source &&
                  candidate.files?.some(
                    (stat) => stat.path === file.path && stat.previousPath === file.previousPath,
                  ),
              );
              const patch =
                answer &&
                splitPatchByFile(answer.diff).find((candidate) => candidate.path === file.path);
              if (answer && patch) {
                entry.completeUnsafe(
                  Exit.succeed({ diffStr: patch.diffStr, truncated: answer.truncated }),
                );
              } else left.push(entry);
            }
            if (left.length === rest.length) break;
            rest = left;
          }
          yield* Effect.forEach(
            rest,
            (entry) =>
              Effect.exit(readOne(entry.request.input)).pipe(
                Effect.map((patch) => entry.completeUnsafe(patch)),
              ),
            { concurrency: "unbounded", discard: true },
          );
        }),
        { concurrency: "unbounded", discard: true },
      );
    }),
  });
  const getGitDiffFilePatch: FilesApi["Service"]["getGitDiffFilePatch"] = Effect.fn(
    "FilesApi.getGitDiffFilePatch",
  )((input) => Effect.request(new FilePatchRead({ input }), patchResolver));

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
      const repositories = result.repositories ?? [];
      // apps/web's turn diff sections: a repository's files are named from the thread's folder.
      const repositoryFiles = repositories.flatMap((repository) => {
        const prefix = repository.relativePath === "" ? "" : `${repository.relativePath}/`;
        return splitPatchByFile(repository.diff).map((file) => ({
          ...file,
          path: `${prefix}${file.path}`,
          previousPath: file.previousPath === null ? null : `${prefix}${file.previousPath}`,
          repository: repository.repositoryPath,
        }));
      });
      return {
        files: [...splitPatchByFile(result.diff), ...repositoryFiles],
        raw: [result.diff, ...repositories.map((repository) => repository.diff)]
          .filter((diff) => diff.trim() !== "")
          .join("\n"),
        repositories: repositories
          .filter((repository) => repository.diff.trim() !== "")
          .map(({ repositoryPath, name, relativePath }) => ({
            repositoryPath,
            name,
            relativePath,
          })),
      };
    },
  );

  const listFolders: FilesApi["Service"]["listFolders"] = Effect.fn("FilesApi.listFolders")(
    function* ({ projectId }) {
      const result = yield* request("listFolders", projectId, (c) =>
        c[WS_METHODS.workspaceListFolders]({ projectId }),
      );
      return result.folders;
    },
  );

  const taskFolder: FilesApi["Service"]["taskFolder"] = Effect.fn("FilesApi.taskFolder")(
    function* ({ worktreePath }) {
      const result = yield* request("taskFolder", worktreePath, (c) =>
        c[WS_METHODS.workspaceTaskFolder]({ worktreePath }),
      );
      return result.taskFolder;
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
      // apps/web's resolveAssetUrl: the URL is the environment's, which is not this page's
      // server for a remote one.
      return yield* rpc
        .resolveUrl(result.relativeUrl)
        .pipe(
          Effect.mapError(
            (cause) =>
              new FilesRequestError({ operation: "createFileUrl", target: relativePath, cause }),
          ),
        );
    },
  );

  const createImageUrl: FilesApi["Service"]["createImageUrl"] = Effect.fn(
    "FilesApi.createImageUrl",
  )(function* ({ threadId, cwd, relativePath }) {
    const result = yield* request("createFileUrl", relativePath, (c) =>
      c[WS_METHODS.assetsCreateUrl]({
        resource:
          threadId === null
            ? { _tag: "draft-workspace-file", cwd, path: relativePath }
            : { _tag: "media-file", threadId, path: relativePath, hostOnly: true },
      }),
    );
    const url = yield* rpc
      .resolveUrl(result.relativeUrl)
      .pipe(
        Effect.mapError(
          (cause) =>
            new FilesRequestError({ operation: "createFileUrl", target: relativePath, cause }),
        ),
      );
    return { url, fileRevision: result.fileRevision ?? null };
  });

  // apps/web's terminal attach: each new session or dropped stream attaches again from the last
  // output this viewer drew, so the server sends only what came after it.
  const terminalAttach: FilesApi["Service"]["terminalAttach"] = ({
    threadId,
    terminalId,
    cwd,
    cols,
    rows,
  }) =>
    Stream.suspend(() => {
      let cursor: { readonly sessionGeneration: string; afterSequence: number } | null = null;
      let running = false;
      const advance = (sequence: number | undefined) => {
        if (cursor !== null && sequence !== undefined) cursor.afterSequence = sequence;
      };
      const fromSnapshot = (snapshot: TerminalSessionSnapshot): TerminalStreamEvent => {
        const live = snapshot.status === "running" || snapshot.status === "starting";
        const resumed =
          snapshot.incremental === true &&
          cursor !== null &&
          snapshot.sessionGeneration === cursor.sessionGeneration;
        const seen =
          resumed &&
          cursor !== null &&
          snapshot.sequence !== undefined &&
          snapshot.sequence <= cursor.afterSequence;
        running = live;
        cursor =
          snapshot.sessionGeneration !== undefined && snapshot.sequence !== undefined
            ? { sessionGeneration: snapshot.sessionGeneration, afterSequence: snapshot.sequence }
            : null;
        return resumed
          ? TerminalStreamEvent.Output({ data: seen ? "" : snapshot.history })
          : TerminalStreamEvent.Reset({ history: snapshot.history, running: live });
      };
      return rpc.follow((c) =>
        Stream.suspend(() =>
          c[WS_METHODS.terminalAttach]({
            threadId,
            terminalId,
            cwd,
            cols,
            rows,
            restartIfNotRunning: true,
            maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
            ...(cursor === null
              ? {}
              : {
                  ...(running ? { resume: true } : {}),
                  sessionGeneration: cursor.sessionGeneration,
                  afterSequence: cursor.afterSequence,
                }),
          }),
        ).pipe(
          Stream.map((event): TerminalStreamEvent => {
            switch (event.type) {
              case "snapshot":
              case "restarted":
                return fromSnapshot(event.snapshot);
              case "output":
                advance(event.sequence);
                return TerminalStreamEvent.Output({ data: event.data });
              case "exited":
                advance(event.sequence);
                running = false;
                return TerminalStreamEvent.Exited({ exitCode: event.exitCode });
              case "closed":
                advance(event.sequence);
                running = false;
                return TerminalStreamEvent.Closed();
              case "error":
                advance(event.sequence);
                return TerminalStreamEvent.Failed({ message: event.message });
              case "cleared":
                advance(event.sequence);
                return TerminalStreamEvent.Cleared();
              case "activity":
                advance(event.sequence);
                return TerminalStreamEvent.Activity({
                  label: event.label,
                  running: event.hasRunningSubprocess,
                });
            }
          }),
        ),
      );
    }).pipe(
      Stream.mapError(
        (cause) =>
          new FilesRequestError({ operation: "terminalAttach", target: terminalId, cause }),
      ),
    );

  const terminalWrite: FilesApi["Service"]["terminalWrite"] = Effect.fn("FilesApi.terminalWrite")(
    function* ({ threadId, terminalId, data, framing }) {
      yield* request("terminalWrite", terminalId, (c) =>
        c[WS_METHODS.terminalWrite]({ threadId, terminalId, data, ...framing }),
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

  const terminalMetadata: FilesApi["Service"]["terminalMetadata"] = rpc
    .follow((c) => c[WS_METHODS.subscribeTerminalMetadata]({}))
    .pipe(
      Stream.mapError(
        (cause) => new FilesRequestError({ operation: "terminalMetadata", target: "", cause }),
      ),
    );

  return {
    listEntries,
    searchEntries,
    pathKinds,
    readFile,
    openInEditor,
    getGitDiff,
    getGitDiffFilePatch,
    getDiffFileContents,
    listBranchCommits,
    writeFile,
    createFileUrl,
    createImageUrl,
    getTurnDiff,
    listFolders,
    taskFolder,
    terminalAttach,
    terminalWrite,
    terminalClose,
    terminalClear,
    terminalResize,
    terminalMetadata,
  };
});

export const layer = Layer.effect(FilesApi, make);
