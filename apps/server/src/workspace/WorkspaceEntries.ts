// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";

import type {
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemCreateDirectoryInput,
  FilesystemCreateDirectoryResult,
  FilesystemPlacesResult,
  FilesystemSearchDirectoriesInput,
  FilesystemSearchDirectoriesResult,
  ProjectEntry,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectListIgnoredFilesInput,
  ProjectListIgnoredFilesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isExplicitRelativePath,
  isHostPath,
  isNetworkPath,
  isWindowsAbsolutePath,
} from "@t3tools/shared/path";
import { normalizeSearchQuery } from "@t3tools/shared/searchRanking";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { type BoundedFsResult, boundedFsCallError, makeBoundedFsCall } from "./boundedFsCall.ts";
import {
  DIRECTORY_SEARCH_BUDGET_MILLIS,
  DIRECTORY_SEARCH_DEFAULT_LIMIT,
  DIRECTORY_SEARCH_DEFAULT_MAX_DEPTH,
  searchDirectoryTree,
} from "./directorySearch.ts";
import { listFilesystemPlaces } from "./filesystemPlaces.ts";
import { type LinkInspector, resolveLocalDirectory } from "./resolveLocalDirectory.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

export class WorkspaceEntriesWindowsPathUnsupportedError extends Schema.TaggedError<WorkspaceEntriesWindowsPathUnsupportedError>()(
  "WorkspaceEntriesWindowsPathUnsupportedError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    platform: Schema.String,
  },
) {
  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Windows-style workspace path '${this.partialPath}' is not supported on '${this.platform}'${cwd}.`;
  }
}

export class WorkspaceEntriesCurrentProjectRequiredError extends Schema.TaggedError<WorkspaceEntriesCurrentProjectRequiredError>()(
  "WorkspaceEntriesCurrentProjectRequiredError",
  {
    partialPath: Schema.String,
  },
) {
  override get message(): string {
    return `A current project is required to browse relative workspace path '${this.partialPath}'.`;
  }
}

export class WorkspaceEntriesReadDirectoryError extends Schema.TaggedError<WorkspaceEntriesReadDirectoryError>()(
  "WorkspaceEntriesReadDirectoryError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    parentPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  get pathMissing(): boolean {
    return PlatformError.isPlatformError(this.cause)
      ? this.cause.reason._tag === "NotFound"
      : (this.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }

  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Failed to read workspace directory '${this.parentPath}' while browsing '${this.partialPath}'${cwd}.`;
  }
}

export const WorkspaceEntriesBrowseError = Schema.Union([
  WorkspaceEntriesWindowsPathUnsupportedError,
  WorkspaceEntriesCurrentProjectRequiredError,
  WorkspaceEntriesReadDirectoryError,
]);
export type WorkspaceEntriesBrowseError = typeof WorkspaceEntriesBrowseError.Type;

class WorkspaceEntriesCreateDirectoryFailedError extends Schema.TaggedError<WorkspaceEntriesCreateDirectoryFailedError>()(
  "WorkspaceEntriesCreateDirectoryFailedError",
  {
    parentPath: Schema.String,
    failure: Schema.Literals([
      "invalid_directory_name",
      "already_exists",
      "parent_missing",
      "create_directory_failed",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.failure) {
      case "invalid_directory_name":
        return "Enter a valid folder name.";
      case "already_exists":
        return "A file or folder with that name already exists.";
      case "parent_missing":
        return "The parent folder does not exist or is not a directory.";
      case "create_directory_failed":
        return "Failed to create the folder.";
    }
  }
}

export type WorkspaceEntriesCreateDirectoryError =
  | WorkspaceEntriesWindowsPathUnsupportedError
  | WorkspaceEntriesCurrentProjectRequiredError
  | WorkspaceEntriesCreateDirectoryFailedError;

export const WorkspaceEntriesError = Schema.Union([
  WorkspaceEntriesReadDirectoryError,
  WorkspacePaths.WorkspaceRootNotExistsError,
  WorkspacePaths.WorkspaceRootCreateFailedError,
  WorkspacePaths.WorkspaceRootStatFailedError,
  WorkspacePaths.WorkspaceRootNotDirectoryError,
  WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed,
  WorkspaceSearchIndex.WorkspaceSearchIndexScanTimedOut,
  WorkspaceSearchIndex.WorkspaceSearchIndexSearchFailed,
]);
export type WorkspaceEntriesError = typeof WorkspaceEntriesError.Type;

export class WorkspaceEntries extends Context.Service<
  WorkspaceEntries,
  {
    readonly browse: (
      input: FilesystemBrowseInput,
    ) => Effect.Effect<FilesystemBrowseResult, WorkspaceEntriesBrowseError>;
    readonly createDirectory: (
      input: FilesystemCreateDirectoryInput,
    ) => Effect.Effect<FilesystemCreateDirectoryResult, WorkspaceEntriesCreateDirectoryError>;
    /** Home folders and mounted volumes, Finder sidebar style. */
    readonly places: Effect.Effect<FilesystemPlacesResult>;
    /** Folders under a host directory whose name (or relative path) matches the query. */
    readonly searchDirectories: (
      input: FilesystemSearchDirectoriesInput,
    ) => Effect.Effect<FilesystemSearchDirectoriesResult, WorkspaceEntriesBrowseError>;
    readonly list: (
      input: ProjectListEntriesInput,
    ) => Effect.Effect<ProjectListEntriesResult, WorkspaceEntriesError>;
    readonly search: (
      input: ProjectSearchEntriesInput,
    ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceEntriesError>;
    readonly listIgnoredFiles: (
      input: ProjectListIgnoredFilesInput,
    ) => Effect.Effect<ProjectListIgnoredFilesResult, WorkspaceEntriesError>;
    readonly searchContents: (
      input: ProjectSearchContentsInput,
    ) => Effect.Effect<ProjectSearchContentsResult, WorkspaceEntriesError>;
    readonly refresh: (cwd: string, mode?: "passive") => Effect.Effect<void>;
  }
>()("t3/workspace/WorkspaceEntries") {}

/** Ignored files offered for copying; more than this is a build folder, not config. */
const IGNORED_FILES_LIMIT = 200;

/** Paths sent to one `git check-ignore` call when labelling a folder's children. */
const IGNORE_CHECK_CHUNK_SIZE = 1000;

/** Children classified at once when listing a folder; each symlink costs a realpath and a stat. */
const SYMLINK_RESOLVE_BATCH_SIZE = 64;

const resolveBrowseTarget = Effect.fn("WorkspaceEntries.resolveBrowseTarget")(function* (
  input: FilesystemBrowseInput,
  path: Path.Path,
): Effect.fn.Return<
  string,
  WorkspaceEntriesWindowsPathUnsupportedError | WorkspaceEntriesCurrentProjectRequiredError
> {
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32" && isWindowsAbsolutePath(input.partialPath)) {
    return yield* new WorkspaceEntriesWindowsPathUnsupportedError({
      cwd: input.cwd,
      partialPath: input.partialPath,
      platform,
    });
  }

  if (!isExplicitRelativePath(input.partialPath)) {
    return path.resolve(expandHomePath(input.partialPath, yield* HostProcess.HomeDirectory));
  }

  if (!input.cwd) {
    return yield* new WorkspaceEntriesCurrentProjectRequiredError({
      partialPath: input.partialPath,
    });
  }
  return path.resolve(
    expandHomePath(input.cwd, yield* HostProcess.HomeDirectory),
    input.partialPath,
  );
});

const WINDOWS_RESERVED_DIRECTORY_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;

function isValidDirectoryName(name: string, platform: NodeJS.Platform): boolean {
  const trimmed = name.trim();
  if (
    trimmed === "" ||
    trimmed === "." ||
    trimmed === ".." ||
    /[\\/]/.test(trimmed) ||
    trimmed.includes("\0")
  ) {
    return false;
  }
  return (
    platform !== "win32" ||
    (!/[<>:"|?*]/.test(name) &&
      !Array.from(name).some((character) => character.charCodeAt(0) < 32) &&
      !name.endsWith(" ") &&
      !trimmed.endsWith(".") &&
      !WINDOWS_RESERVED_DIRECTORY_NAME.test(trimmed))
  );
}

const nodeErrorCode = (cause: unknown) =>
  Predicate.hasProperty(cause, "code") ? cause.code : undefined;

const isMissingDirectory = (cause: PlatformError.PlatformError) =>
  cause.reason._tag === "NotFound" || nodeErrorCode(cause.reason.cause) === "ENOTDIR";

// A link to an unresponsive network share must not hold up the local entries beside it.
const SYMLINK_TARGET_STAT_TIMEOUT = Duration.seconds(1);
// Leave one of Node's default four libuv workers free for unrelated filesystem calls.
const MAX_CONCURRENT_BOUNDED_FS_CALLS = 3;
// Across all browse requests, so stalled link stats always leave a slot for folder reads.
const MAX_PENDING_SYMLINK_TARGET_STATS = MAX_CONCURRENT_BOUNDED_FS_CALLS - 1;
// Browse reads leave capacity for the picker's other operations.
const MAX_PENDING_BROWSE_READS = 2;
// Allow time for a slow disk to spin up without hanging the picker on a dead mount.
const BROWSE_READ_DIRECTORY_TIMEOUT = Duration.seconds(5);
const CREATE_DIRECTORY_BUDGET_MILLIS = 5_000;

const createDirectoryError = (
  parentPath: string,
  failure: WorkspaceEntriesCreateDirectoryFailedError["failure"],
  cause?: unknown,
) => new WorkspaceEntriesCreateDirectoryFailedError({ parentPath, failure, cause });

const readDirents = (directory: string) => NodeFSP.readdir(directory, { withFileTypes: true });

const lstatType = (stats: { isDirectory(): boolean; isSymbolicLink(): boolean }) =>
  stats.isDirectory() ? "Directory" : stats.isSymbolicLink() ? "SymbolicLink" : "File";

/** @public */
export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceSearchIndexes = yield* WorkspaceSearchIndex.WorkspaceSearchIndexMap;
  const boundedFsCall = makeBoundedFsCall(MAX_CONCURRENT_BOUNDED_FS_CALLS);
  // A stat holds its link slot until it settles in the shared pool, even after timing out.
  const symlinkTargetStatSlots = makeBoundedFsCall(MAX_PENDING_SYMLINK_TARGET_STATS);
  const statSymlinkTarget = (target: string) =>
    Effect.suspend(() => {
      let innerRequest: { cancelPending(): boolean } | undefined;
      return symlinkTargetStatSlots(() => {
        const request = boundedFsCall.enqueue(() => NodeFSP.stat(target));
        innerRequest = request;
        return request?.promise ?? Promise.resolve({ status: "busy" } as const);
      }, SYMLINK_TARGET_STAT_TIMEOUT).pipe(
        Effect.ensuring(Effect.sync(() => void innerRequest?.cancelPending())),
        Effect.map((result) => (result.status === "done" ? result.value : result)),
      );
    });
  const vcsProcess = yield* VcsProcess.VcsProcess;

  const normalizeWorkspaceRoot = Effect.fn("WorkspaceEntries.normalizeWorkspaceRoot")(function* (
    cwd: string,
  ): Effect.fn.Return<string, WorkspaceEntriesError> {
    return yield* workspacePaths.normalizeWorkspaceRoot(cwd);
  });

  // Refreshing goes through `get`, which restarts the map's idle timer, so idleness is measured
  // from the last search, not the last refresh.
  const lastSearchedAt = new Map<string, number>();
  const indexIdleMillis = Duration.toMillis(WorkspaceSearchIndex.WORKSPACE_INDEX_IDLE_TTL);
  const markSearched = (indexKey: string, now: number) => {
    // A record older than the timeout counts the same as none, so it can go.
    for (const [key, searchedAt] of lastSearchedAt) {
      if (now - searchedAt >= indexIdleMillis) lastSearchedAt.delete(key);
    }
    lastSearchedAt.set(indexKey, now);
  };

  const refresh: WorkspaceEntries["Service"]["refresh"] = Effect.fn("WorkspaceEntries.refresh")(
    function* (cwd, mode) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(cwd).pipe(
        Effect.orElseSucceed(() => cwd),
      );
      for (const variant of WorkspaceSearchIndex.WORKSPACE_SEARCH_INDEX_VARIANTS) {
        const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, variant);
        if (!(yield* RcMap.has(workspaceSearchIndexes.rcMap, indexKey))) {
          continue;
        }
        const searchedAt = lastSearchedAt.get(indexKey) ?? 0;
        if ((yield* Clock.currentTimeMillis) - searchedAt >= indexIdleMillis) {
          lastSearchedAt.delete(indexKey);
          yield* workspaceSearchIndexes.invalidate(indexKey);
          continue;
        }
        const recoverRefreshFailure = Effect.fn("WorkspaceEntries.recoverRefreshFailure")(
          function* (
            cause:
              | WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed
              | WorkspaceSearchIndex.WorkspaceSearchIndexRefreshFailed,
          ) {
            yield* Effect.logWarning("Failed to refresh workspace search index", {
              cwd,
              variant,
              cause,
            });
            yield* workspaceSearchIndexes.invalidate(indexKey);
          },
        );
        yield* Effect.gen(function* () {
          const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
          yield* searchIndex.refresh(mode);
        }).pipe(
          Effect.provide(workspaceSearchIndexes.get(indexKey)),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: recoverRefreshFailure,
            WorkspaceSearchIndexRefreshFailed: recoverRefreshFailure,
          }),
        );
      }
    },
  );

  const boundedPathCall = Effect.fnUntraced(function* <A>(
    deadline: number,
    method: string,
    target: string,
    run: () => Promise<A>,
  ) {
    const remainingMillis = deadline - (yield* Clock.currentTimeMillis);
    const result: BoundedFsResult<A> =
      remainingMillis > 0
        ? yield* boundedFsCall(run, Duration.millis(remainingMillis))
        : { status: "busy" };
    if (result.status === "done") return result.value;
    return yield* boundedFsCallError(method, target, result);
  });
  const boundedLinkInspector = (deadline: number): LinkInspector => ({
    lstat: (target) =>
      boundedPathCall(deadline, "lstat", target, () => NodeFSP.lstat(target)).pipe(
        Effect.map((stats) => ({ type: lstatType(stats) })),
      ),
    readLink: (target) =>
      boundedPathCall(deadline, "readLink", target, () => NodeFSP.readlink(target)),
  });

  // Reopening a folder joins its queued or running read, even after a running read times out.
  const enqueueBrowseRead = (directory: string) =>
    boundedFsCall.enqueue(() => readDirents(directory));
  const pendingBrowseReads = new Map<
    string,
    NonNullable<ReturnType<typeof enqueueBrowseRead>> & { readers: number }
  >();
  const readBrowseDirectory = (directory: string) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const pending = pendingBrowseReads.get(directory);
        if (pending !== undefined) {
          pending.readers++;
          return pending;
        }
        if (pendingBrowseReads.size >= MAX_PENDING_BROWSE_READS) return undefined;
        const request = enqueueBrowseRead(directory);
        if (request === undefined) return undefined;

        const read = { ...request, readers: 1 };
        pendingBrowseReads.set(directory, read);
        void read.promise.finally(() => {
          if (pendingBrowseReads.get(directory) === read) pendingBrowseReads.delete(directory);
        });
        return read;
      }),
      (read) =>
        read?.wait(BROWSE_READ_DIRECTORY_TIMEOUT) ?? Effect.succeed({ status: "busy" } as const),
      (read) =>
        Effect.sync(() => {
          if (read === undefined) return;
          read.readers--;
          if (read.readers === 0 && read.cancelPending()) pendingBrowseReads.delete(directory);
        }),
    );

  const browse: WorkspaceEntries["Service"]["browse"] = Effect.fn("WorkspaceEntries.browse")(
    function* (input) {
      const resolvedInputPath = yield* resolveBrowseTarget(input, path);
      const endsWithSeparator = /[\\/]$/.test(input.partialPath) || input.partialPath === "~";
      const parentPath = endsWithSeparator ? resolvedInputPath : path.dirname(resolvedInputPath);
      const prefix = endsWithSeparator ? "" : path.basename(resolvedInputPath);

      const readError = (cause: unknown) =>
        new WorkspaceEntriesReadDirectoryError({
          cwd: input.cwd,
          partialPath: input.partialPath,
          parentPath,
          cause,
        });
      const read = yield* readBrowseDirectory(parentPath);
      if (read.status === "busy") {
        return yield* readError(boundedFsCallError("readdir", parentPath, read));
      }
      if (read.status === "failed") {
        const code = nodeErrorCode(read.cause);
        if (code !== "EACCES" && code !== "EPERM") return yield* readError(read.cause);
      }
      const dirents = read.status === "done" ? read.value : [];

      const showHidden = endsWithSeparator || prefix.startsWith(".");
      const lowerPrefix = prefix.toLowerCase();
      const entries: Array<{ readonly name: string; readonly fullPath: string }> = [];
      const symlinkCandidates: Array<{ readonly name: string; readonly fullPath: string }> = [];
      for (const dirent of dirents) {
        if (
          !dirent.name.toLowerCase().startsWith(lowerPrefix) ||
          (!showHidden && dirent.name.startsWith("."))
        ) {
          continue;
        }
        const fullPath = path.join(parentPath, dirent.name);
        if (dirent.isDirectory()) {
          entries.push({ name: dirent.name, fullPath });
        } else if (dirent.isSymbolicLink()) {
          symlinkCandidates.push({ name: dirent.name, fullPath });
        }
      }
      if (symlinkCandidates.length > 0) {
        const resolvedSymlinks = yield* Effect.forEach(
          symlinkCandidates,
          (candidate) =>
            statSymlinkTarget(candidate.fullPath).pipe(
              Effect.map((result) =>
                result.status === "done" && result.value.isDirectory() ? candidate : null,
              ),
            ),
          { concurrency: MAX_PENDING_SYMLINK_TARGET_STATS },
        );
        for (const candidate of resolvedSymlinks) {
          if (candidate !== null) entries.push(candidate);
        }
      }

      return {
        parentPath,
        entries: entries.toSorted((left, right) =>
          left.name.localeCompare(right.name, undefined, { numeric: true }),
        ),
      };
    },
  );

  const createDirectory: WorkspaceEntries["Service"]["createDirectory"] = Effect.fn(
    "WorkspaceEntries.createDirectory",
  )(function* (input) {
    const platform = yield* HostProcess.Platform;
    if (!isValidDirectoryName(input.name, platform)) {
      return yield* createDirectoryError(input.parentPath, "invalid_directory_name");
    }
    const relative = isExplicitRelativePath(input.parentPath);
    const anchor = relative ? (input.cwd ?? "") : input.parentPath;
    if (relative && !anchor) {
      return yield* new WorkspaceEntriesCurrentProjectRequiredError({
        partialPath: input.parentPath,
      });
    }
    const expandedAnchor = expandHomePath(anchor, yield* HostProcess.HomeDirectory);
    if (platform !== "win32" && isWindowsAbsolutePath(expandedAnchor)) {
      return yield* new WorkspaceEntriesWindowsPathUnsupportedError({
        cwd: input.cwd,
        partialPath: input.parentPath,
        platform,
      });
    }
    if (
      (anchor !== "~" && !isHostPath(anchor)) ||
      !path.isAbsolute(expandedAnchor) ||
      isNetworkPath(anchor) ||
      isNetworkPath(expandedAnchor)
    ) {
      return yield* createDirectoryError(input.parentPath, "create_directory_failed");
    }

    const name = input.name.trim();
    const parentPath = relative
      ? path.resolve(expandedAnchor, input.parentPath)
      : path.resolve(expandedAnchor);
    const deadline = (yield* Clock.currentTimeMillis) + CREATE_DIRECTORY_BUDGET_MILLIS;
    const parentError = (cause: PlatformError.PlatformError) =>
      createDirectoryError(
        parentPath,
        isMissingDirectory(cause) ? "parent_missing" : "create_directory_failed",
        cause,
      );
    const localParent = yield* resolveLocalDirectory(
      parentPath,
      path,
      boundedLinkInspector(deadline),
    ).pipe(Effect.mapError(parentError));
    if (localParent.kind !== "local") {
      return yield* createDirectoryError(
        parentPath,
        localParent.kind === "network" ? "create_directory_failed" : "parent_missing",
      );
    }
    const canonicalParent = yield* boundedPathCall(deadline, "realPath", localParent.path, () =>
      NodeFSP.realpath(localParent.path),
    ).pipe(Effect.mapError(parentError));
    if (isNetworkPath(canonicalParent)) {
      return yield* createDirectoryError(parentPath, "create_directory_failed");
    }

    const target = path.join(canonicalParent, name);
    yield* boundedPathCall(deadline, "mkdir", target, () =>
      NodeFSP.mkdir(target, { recursive: false }),
    ).pipe(
      Effect.mapError((cause) =>
        cause.reason._tag === "AlreadyExists"
          ? createDirectoryError(parentPath, "already_exists", cause)
          : parentError(cause),
      ),
    );
    return { path: path.join(parentPath, name), name };
  });

  const places: WorkspaceEntries["Service"]["places"] = Effect.gen(function* () {
    return yield* listFilesystemPlaces({
      homeDir: yield* HostProcess.HomeDirectory,
      platform: yield* HostProcess.Platform,
      username: yield* HostProcess.Username,
      path,
      boundedFsCall,
    });
  }).pipe(Effect.withSpan("WorkspaceEntries.places"));

  const searchDirectories: WorkspaceEntries["Service"]["searchDirectories"] = Effect.fn(
    "WorkspaceEntries.searchDirectories",
  )(function* (input) {
    // The budget covers the root checks too, so a hung mount cannot outlast it.
    const deadline = (yield* Clock.currentTimeMillis) + DIRECTORY_SEARCH_BUDGET_MILLIS;
    const platform = yield* HostProcess.Platform;
    if (platform !== "win32" && isWindowsAbsolutePath(input.rootPath)) {
      return yield* new WorkspaceEntriesWindowsPathUnsupportedError({
        partialPath: input.rootPath,
        platform,
      });
    }
    if (input.rootPath !== "~" && !isHostPath(input.rootPath)) {
      return yield* new WorkspaceEntriesCurrentProjectRequiredError({
        partialPath: input.rootPath,
      });
    }
    const expandedRoot = expandHomePath(input.rootPath, yield* HostProcess.HomeDirectory);
    const requestedRoot = path.resolve(expandedRoot);
    const readError = (cause: unknown) =>
      new WorkspaceEntriesReadDirectoryError({
        partialPath: input.rootPath,
        parentPath: requestedRoot,
        cause,
      });
    const notLocalDirectory = () =>
      readError(
        PlatformError.systemError({
          _tag: "BadResource",
          module: "FileSystem",
          method: "searchDirectories",
          pathOrDescriptor: requestedRoot,
          description: "Not a local directory",
        }),
      );
    if (isNetworkPath(expandedRoot)) return yield* notLocalDirectory();
    // Resolve link by link before any stat so a share is refused without being contacted.
    const localRoot = yield* resolveLocalDirectory(
      requestedRoot,
      path,
      boundedLinkInspector(deadline),
    ).pipe(Effect.mapError(readError));
    if (localRoot.kind !== "local") return yield* notLocalDirectory();
    const rootPath = yield* boundedPathCall(deadline, "realPath", localRoot.path, () =>
      NodeFSP.realpath(localRoot.path),
    ).pipe(Effect.mapError(readError));
    if (isNetworkPath(rootPath)) return yield* notLocalDirectory();
    const result = yield* searchDirectoryTree({
      rootPath,
      query: input.query,
      limit: input.limit ?? DIRECTORY_SEARCH_DEFAULT_LIMIT,
      maxDepth: input.maxDepth ?? DIRECTORY_SEARCH_DEFAULT_MAX_DEPTH,
      deadline,
      path,
      boundedFsCall,
    }).pipe(Effect.mapError(readError));
    return { rootPath, ...result };
  });

  const search: WorkspaceEntries["Service"]["search"] = Effect.fn("WorkspaceEntries.search")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      const normalizedQuery = normalizeSearchQuery(input.query, {
        trimLeadingPattern: /^[@./]+/,
      });
      const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths");
      markSearched(indexKey, yield* Clock.currentTimeMillis);
      const result = yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        return yield* searchIndex.search(normalizedQuery, input.limit, input.kind, input.imageOnly);
      }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
      if (input.kind === "directory" || input.imageOnly) return result;
      const worktreeFiles = yield* findNestedWorktreeFiles(
        normalizedCwd,
        input.query,
        result.entries,
      );
      if (worktreeFiles.length === 0) return result;
      const entries = [...worktreeFiles, ...result.entries];
      return {
        entries: entries.slice(0, input.limit),
        truncated: result.truncated || entries.length > input.limit,
      };
    },
  );

  // The index skips gitignored folders, where agents often put worktrees (`.worktrees/x`).
  // A path relative to such a worktree is found only when it names an existing file exactly.
  const findNestedWorktreeFiles = Effect.fn("WorkspaceEntries.findNestedWorktreeFiles")(function* (
    cwd: string,
    query: string,
    indexed: ReadonlyArray<ProjectEntry>,
  ) {
    const relativePath = query.trim().replaceAll("\\", "/");
    if (
      !relativePath.includes("/") ||
      relativePath.endsWith("/") ||
      path.isAbsolute(relativePath) ||
      isWindowsAbsolutePath(relativePath) ||
      relativePath.split("/").some((segment) => segment === "..") ||
      indexed.some(
        (entry) =>
          entry.kind === "file" &&
          (entry.path === relativePath || entry.path.endsWith(`/${relativePath}`)),
      )
    ) {
      return [];
    }
    const listWorktrees = (args: ReadonlyArray<string>) =>
      vcsProcess
        .run({
          operation: "WorkspaceEntries.listWorktrees",
          command: "git",
          args: ["worktree", "list", "--porcelain", ...args],
          cwd,
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        })
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout : undefined)),
          Effect.orElseSucceed(() => undefined),
        );
    // Only NUL framing keeps a newline in a worktree path. Pre-2.36 Git rejects `-z`.
    const listed =
      (yield* listWorktrees(["-z"])) ?? (yield* listWorktrees([]))?.replaceAll("\n", "\0");
    if (listed === undefined) return [];
    const realCwd = yield* Effect.promise(() => NodeFSP.realpath(cwd).catch(() => cwd));
    const worktreeRoots = listed.split("\0\0").flatMap((record) => {
      const fields = record.split("\0");
      const worktree = fields.find((field) => field.startsWith("worktree "));
      // A `prunable` record's directory is gone; another checkout may now sit there.
      if (worktree === undefined || fields.some((field) => field.startsWith("prunable"))) return [];
      const root = worktree.slice("worktree ".length);
      const relativeRoot = path.relative(realCwd, root);
      return relativeRoot === "" ||
        relativeRoot === ".." ||
        relativeRoot.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeRoot)
        ? []
        : [relativeRoot.split(path.sep).join("/")];
    });
    const matches = yield* Effect.promise(() =>
      Promise.all(
        worktreeRoots.map(async (relativeRoot) => {
          const candidate = `${relativeRoot}/${relativePath}`;
          const stat = await NodeFSP.stat(path.join(realCwd, candidate)).catch(() => null);
          return stat?.isFile() ? candidate : null;
        }),
      ),
    );
    return matches
      .filter((candidate) => candidate !== null)
      .map((candidate): ProjectEntry => ({ path: candidate, kind: "file" }));
  });

  const searchContents: WorkspaceEntries["Service"]["searchContents"] = Effect.fn(
    "WorkspaceEntries.searchContents",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
    const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "content");
    markSearched(indexKey, yield* Clock.currentTimeMillis);
    return yield* Effect.gen(function* () {
      const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
      return yield* searchIndex.searchContents(input);
    }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
  });

  const list: WorkspaceEntries["Service"]["list"] = Effect.fn("WorkspaceEntries.list")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      if (input.directoryPath !== undefined) {
        const directoryPath = input.directoryPath;
        const toError = (cause: unknown) =>
          new WorkspaceEntriesReadDirectoryError({
            cwd: normalizedCwd,
            partialPath: directoryPath,
            parentPath: path.resolve(normalizedCwd, directoryPath),
            cause,
          });
        const target =
          directoryPath === ""
            ? { absolutePath: normalizedCwd, relativePath: "" }
            : yield* workspacePaths
                .resolveRelativePathWithinRoot({
                  workspaceRoot: normalizedCwd,
                  relativePath: directoryPath,
                })
                .pipe(Effect.mapError(toError));
        const { entries, throughSymlink, nestedGitRoots } = yield* Effect.tryPromise({
          try: async () => {
            const root = await NodeFSP.realpath(normalizedCwd);
            const isSameOrInside = (parent: string, child: string) => {
              const relativeChild = path.relative(parent, child);
              return (
                relativeChild !== ".." &&
                !relativeChild.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relativeChild)
              );
            };
            // `filesystem:read` covers the whole OS account, so links may lead out of the
            // root, but not onto a share: Windows signs in to it with the user's credentials.
            const isListable = (resolved: string) =>
              isSameOrInside(root, resolved)
                ? !path.relative(root, resolved).split(path.sep).includes(".git")
                : !isNetworkPath(resolved) && !resolved.split(path.sep).includes(".git");
            const directory = await NodeFSP.realpath(target.absolutePath);
            const relative = path.relative(root, directory);
            if (!isListable(directory) || target.relativePath.split("/").includes(".git")) {
              throw new Error("Directory must not be a network share or inside .git.");
            }
            const children = await NodeFSP.readdir(directory, { withFileTypes: true });
            // Reject canonical ancestors so "Expand all folders" cannot follow a cycle.
            let visitedFolders: Promise<ReadonlyArray<string>> | undefined;
            const loadVisitedFolders = () =>
              (visitedFolders ??= (async () => {
                const folders = [root];
                let current = normalizedCwd;
                for (const segment of target.relativePath.split("/").filter(Boolean)) {
                  current = path.join(current, segment);
                  folders.push(await NodeFSP.realpath(current));
                }
                return folders;
              })());
            const resolveSymlinkKind = async (
              name: string,
            ): Promise<ProjectEntry["kind"] | undefined> => {
              const resolved = await NodeFSP.realpath(path.join(directory, name)).catch(
                () => undefined,
              );
              if (resolved === undefined || !isListable(resolved)) return undefined;
              const stat = await NodeFSP.stat(resolved).catch(() => undefined);
              if (stat?.isFile()) return "file";
              if (!stat?.isDirectory()) return undefined;
              const folders = await loadVisitedFolders();
              return folders.some((folder) => isSameOrInside(resolved, folder))
                ? undefined
                : "directory";
            };
            // Bound filesystem work for directories such as pnpm node_modules.
            const kinds: Array<ProjectEntry["kind"] | undefined> = [];
            for (let offset = 0; offset < children.length; offset += SYMLINK_RESOLVE_BATCH_SIZE) {
              kinds.push(
                ...(await Promise.all(
                  children
                    .slice(offset, offset + SYMLINK_RESOLVE_BATCH_SIZE)
                    .map(async (child): Promise<ProjectEntry["kind"] | undefined> => {
                      if (child.name === ".git") return undefined;
                      if (child.isDirectory()) return "directory";
                      if (child.isFile()) return "file";
                      return child.isSymbolicLink() ? resolveSymlinkKind(child.name) : undefined;
                    }),
                )),
              );
            }
            const nestedGitRoots: Array<string> = [];
            const segments = target.relativePath.split("/").filter(Boolean);
            for (let index = 1; index <= segments.length; index += 1) {
              const candidate = segments.slice(0, index).join("/");
              const dotGit = await NodeFSP.lstat(path.join(normalizedCwd, candidate, ".git")).catch(
                () => null,
              );
              if (dotGit) nestedGitRoots.push(candidate);
            }
            return {
              nestedGitRoots,
              entries: children.flatMap((child, index): ProjectEntry[] => {
                const kind = kinds[index];
                if (kind === undefined) return [];
                return [
                  {
                    path: target.relativePath ? `${target.relativePath}/${child.name}` : child.name,
                    kind,
                  },
                ];
              }),
              // Git refuses to classify paths beyond a symbolic link.
              throughSymlink: relative !== target.relativePath.split("/").join(path.sep),
            };
          },
          catch: toError,
        });
        let gitRoot = "";
        let gitPrefix = "";
        // stdin avoids argument limits; ignore classification is optional without git/repositories.
        // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
        const checkIgnore = (paths: ReadonlyArray<string>) =>
          vcsProcess
            .run({
              operation: "WorkspaceEntries.list",
              command: "git",
              args: ["-c", "core.fsmonitor=false", "check-ignore", "-z", "--stdin"],
              cwd: path.join(normalizedCwd, gitRoot),
              stdin: `${paths.map((entryPath) => `./${entryPath.slice(gitPrefix.length)}`).join("\0")}\0`,
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              maxOutputBytes: 16 * 1024 * 1024,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
        // Git refuses paths inside a submodule (128) but still answers for nested clones.
        for (const nestedGitRoot of nestedGitRoots) {
          if ((yield* checkIgnore([`${nestedGitRoot}/.git`]))?.exitCode !== 128) continue;
          gitRoot = nestedGitRoot;
          gitPrefix = `${gitRoot}/`;
        }
        const directoryGitPath = target.relativePath.slice(gitPrefix.length);
        // Check ignored folders once to avoid child index lookups; exit 0 guarantees no tracked descendants.
        // Symlinks and glob characters still need per-child checks.
        if (
          entries.length > IGNORE_CHECK_CHUNK_SIZE &&
          directoryGitPath !== "" &&
          !throughSymlink &&
          !/[*?[\\]/.test(directoryGitPath) &&
          (yield* checkIgnore([target.relativePath]))?.exitCode === 0
        ) {
          return {
            entries: entries.map((entry) => ({ ...entry, ignored: true })),
            truncated: false,
          };
        }
        const ignored = new Set<string>();
        for (let offset = 0; offset < entries.length; offset += IGNORE_CHECK_CHUNK_SIZE) {
          const result = yield* checkIgnore(
            entries.slice(offset, offset + IGNORE_CHECK_CHUNK_SIZE).map((entry) => entry.path),
          );
          if (!result || (result.exitCode !== 0 && result.exitCode !== 1)) break;
          for (const ignoredPath of result.stdout.split("\0")) {
            ignored.add(gitPrefix + ignoredPath.replace(/^\.\//, ""));
          }
        }
        return {
          entries: entries.map((entry) =>
            ignored.has(entry.path) ? { ...entry, ignored: true } : entry,
          ),
          truncated: false,
        };
      }
      const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths");
      markSearched(indexKey, yield* Clock.currentTimeMillis);
      return yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        return yield* searchIndex.list();
      }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
    },
  );

  const listIgnoredFiles: WorkspaceEntries["Service"]["listIgnoredFiles"] = Effect.fn(
    "WorkspaceEntries.listIgnoredFiles",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
    // `--directory` reports a folder holding nothing but ignored files as one
    // `name/` entry, which is how `node_modules` and build output drop out.
    const result = yield* vcsProcess
      .run({
        operation: "WorkspaceEntries.listIgnoredFiles",
        command: "git",
        args: [
          "-c",
          "core.fsmonitor=false",
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "--no-empty-directory",
          "-z",
        ],
        cwd: normalizedCwd,
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        maxOutputBytes: 4 * 1024 * 1024,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (!result || result.exitCode !== 0) return { files: [], truncated: false };
    // Filter before the cap so files sorting past it stay reachable by search.
    const query = input.query?.toLowerCase() ?? "";
    const paths = result.stdout
      .split("\0")
      .filter(
        (entry) => entry.length > 0 && !entry.endsWith("/") && entry.toLowerCase().includes(query),
      )
      .toSorted();
    const files = yield* Effect.promise(() =>
      Promise.all(
        paths.slice(0, IGNORED_FILES_LIMIT).map(async (relativePath) => {
          // lstat: following a link could stall on a slow or remote target.
          const stat = await NodeFSP.lstat(path.join(normalizedCwd, relativePath)).catch(
            () => null,
          );
          return stat?.isFile() ? { path: relativePath, byteLength: stat.size } : null;
        }),
      ),
    );
    return {
      files: files.filter((file) => file !== null),
      truncated: paths.length > IGNORED_FILES_LIMIT,
    };
  });

  return WorkspaceEntries.of({
    browse,
    createDirectory,
    list,
    listIgnoredFiles,
    places,
    refresh,
    search,
    searchContents,
    searchDirectories,
  });
});

export const layer = Layer.effect(WorkspaceEntries, make).pipe(
  Layer.provide(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer),
  Layer.provide(VcsProcess.layer),
);
