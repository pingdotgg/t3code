// oxlint-disable effecttsgo/node-builtin-import -- listing needs Dirents from readdir and Promise-based stat/realpath inside async scans
import * as NodeFSP from "node:fs/promises";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";

import type { FilesystemBrowseInput, FilesystemBrowseResult } from "@t3tools/contracts/filesystem";
import type {
  ProjectEntry,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectListIgnoredFilesInput,
  ProjectListIgnoredFilesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts/project";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isExplicitRelativePath, isNetworkPath, isWindowsAbsolutePath } from "@t3tools/shared/path";
import { PATH_QUERY_PREFIX_PATTERN, scoreQueryMatch } from "@t3tools/shared/searchRanking";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as VcsProcess from "../vcs/VcsProcess.ts";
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
    return (this.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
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

/** Below this many files, another Git process can cost more than the index lookups it saves. */
const MIN_FILES_FOR_TRACKED_LOOKUP = 100;

/** A branch HEAD is `ref: refs/heads/<name>`; a longer file is not one to trust. */
const HEAD_READ_LIMIT = 512;

/** Children classified at once when listing a folder; each symlink costs a realpath and a stat. */
const SYMLINK_RESOLVE_BATCH_SIZE = 64;

const resolveBrowseTarget = Effect.fn("WorkspaceEntries.resolveBrowseTarget")(function* (
  input: FilesystemBrowseInput,
  path: Path.Path,
): Effect.fn.Return<string, WorkspaceEntriesBrowseError> {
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

// A link to an unresponsive network share must not hold up the local entries beside it.
const SYMLINK_TARGET_STAT_TIMEOUT = Duration.seconds(1);
// A timed-out stat cannot be cancelled and keeps a libuv worker (4 by default) busy,
// so cap target stats in flight to leave most of the pool to other fs work.
const MAX_PENDING_SYMLINK_TARGET_STATS = 2;
// Passive post-turn refreshes rescan live indexes; retire variants not searched recently
// instead of rebuilding them after every turn for the full idle TTL.
const PASSIVE_REFRESH_ACTIVE_WINDOW = Duration.minutes(2);

/** @public */
export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcess.Platform;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceSearchIndexes = yield* WorkspaceSearchIndex.WorkspaceSearchIndexMap;
  let pendingSymlinkTargetStats = 0;
  const statSymlinkTarget = (candidate: { readonly name: string; readonly fullPath: string }) => {
    if (pendingSymlinkTargetStats >= MAX_PENDING_SYMLINK_TARGET_STATS) {
      return Promise.resolve(null);
    }
    pendingSymlinkTargetStats++;
    return NodeFSP.stat(candidate.fullPath)
      .then(
        (stats) => (stats.isDirectory() ? candidate : null),
        () => null,
      )
      .finally(() => {
        pendingSymlinkTargetStats--;
      });
  };
  const vcsProcess = yield* VcsProcess.VcsProcess;

  // macOS stores many file names in NFD, while the UI and keyboard input use NFC.
  const normalizeDisplayPath = (filePath: string) =>
    hostPlatform === "darwin" ? filePath.normalize("NFC") : filePath;
  const normalizeFilesystemPath = (filePath: string) =>
    hostPlatform === "darwin" ? filePath.normalize("NFD") : filePath;
  const normalizeComparablePath = (filePath: string) =>
    hostPlatform === "darwin" ? filePath.normalize("NFC") : filePath;
  const searchQueryVariants = (query: string) =>
    hostPlatform === "darwin"
      ? [...new Set([query, query.normalize("NFC"), query.normalize("NFD")])]
      : [query];
  const scoreSearchEntry = (entry: ProjectEntry, query: string) => {
    const normalizedPath = normalizeComparablePath(entry.path).toLowerCase();
    const normalizedQuery = normalizeComparablePath(query).trim().toLowerCase();
    if (normalizedQuery === "") return 0;
    const basename = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
    const scoreValue = (value: string, term: string) =>
      scoreQueryMatch({
        value,
        query: term,
        exactBase: 0,
        prefixBase: 10,
        boundaryBase: 20,
        includesBase: 30,
        fuzzyBase: 40,
      });
    const scoreTerm = (term: string) => {
      const pathScore = scoreValue(normalizedPath, term);
      const basenameScore = scoreValue(basename, term);
      return Math.min(
        pathScore ?? Number.POSITIVE_INFINITY,
        basenameScore ?? Number.POSITIVE_INFINITY,
      );
    };
    const terms = normalizedQuery.split(/\s+/u).filter(Boolean);
    const termScores = terms.map(scoreTerm);
    if (termScores.some((score) => !Number.isFinite(score))) return Number.POSITIVE_INFINITY;
    return termScores.reduce((total, score) => total + score, 0);
  };
  const normalizeProjectEntriesResult = <
    T extends { readonly entries: ReadonlyArray<ProjectEntry> },
  >(
    result: T,
  ): T =>
    hostPlatform === "darwin"
      ? {
          ...result,
          entries: result.entries.map((entry) => ({
            ...entry,
            path: normalizeDisplayPath(entry.path),
          })),
        }
      : result;

  // Git uses `cwd/.git` once it holds HEAD, objects and refs. `worktree list` then lists cwd
  // itself plus registrations under `.git/worktrees`, so with neither that nor a `commondir`
  // redirect there is no nested worktree. Anything unusual falls back to asking Git, whose
  // call has a timeout; so nothing here follows a symlink, which may lead to a hung mount.
  const isPlainMainCheckout = async (cwd: string) => {
    const gitDir = path.join(cwd, ".git");
    const isMissing = (name: string) =>
      NodeFSP.lstat(path.join(gitDir, name)).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === "ENOENT",
      );
    const isSearchableDirectory = async (name: string) => {
      const directory = path.join(gitDir, name);
      if (!(await NodeFSP.lstat(directory)).isDirectory()) return false;
      await NodeFSP.access(directory, NodeFSP.constants.X_OK);
      return true;
    };
    try {
      if (
        !(await NodeFSP.lstat(gitDir)).isDirectory() ||
        !(await isMissing("worktrees")) ||
        !(await isMissing("commondir")) ||
        !(await isSearchableDirectory("objects")) ||
        !(await isSearchableDirectory("refs"))
      ) {
        return false;
      }
      // Windows has no O_NOFOLLOW or O_NONBLOCK, so lstat first keeps open off a symlink.
      const headPath = path.join(gitDir, "HEAD");
      if (!(await NodeFSP.lstat(headPath)).isFile()) return false;
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFSP.constants;
      const head = await NodeFSP.open(headPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        if (!(await head.stat()).isFile()) return false;
        const buffer = Buffer.alloc(HEAD_READ_LIMIT);
        const { bytesRead } = await head.read(buffer, 0, HEAD_READ_LIMIT, 0);
        return (
          bytesRead < HEAD_READ_LIMIT &&
          /^ref: refs\/heads\/[^\0\n]+\n?$/.test(buffer.toString("utf8", 0, bytesRead))
        );
      } finally {
        await head.close();
      }
    } catch {
      return false;
    }
  };

  // Refreshing goes through `get`, which restarts the map's idle timer, so idleness is measured
  // from the last search, not the last refresh.
  const searches = new Map<string, { at: number; identity: string }>();
  const indexIdleMillis = Duration.toMillis(WorkspaceSearchIndex.WORKSPACE_INDEX_IDLE_TTL);
  const passiveRefreshActiveMillis = Duration.toMillis(PASSIVE_REFRESH_ACTIVE_WINDOW);
  const normalizeWorkspaceRoot = Effect.fn("WorkspaceEntries.normalizeWorkspaceRoot")(function* (
    cwd: string,
    searching?: WorkspaceSearchIndex.WorkspaceSearchIndexVariant,
  ) {
    let identity = "";
    const root = yield* workspacePaths.normalizeWorkspaceRoot(cwd, {
      onStat: (info) => {
        if (Option.isSome(info.ino)) identity = `${info.dev}:${info.ino.value}`;
      },
    });
    // A watcher follows the original directory when another one takes its place at the same path.
    for (const variant of WorkspaceSearchIndex.WORKSPACE_SEARCH_INDEX_VARIANTS) {
      const key = WorkspaceSearchIndex.workspaceSearchIndexKey(root, variant);
      const previous = searches.get(key);
      if (previous && previous.identity !== identity) {
        searches.delete(key);
        yield* workspaceSearchIndexes.invalidate(key);
      }
    }
    if (searching) {
      const now = yield* Clock.currentTimeMillis;
      // A refresh just before the timeout keeps an index for one more, and it needs its identity.
      for (const [key, search] of searches) {
        if (now - search.at >= 2 * indexIdleMillis) searches.delete(key);
      }
      searches.set(WorkspaceSearchIndex.workspaceSearchIndexKey(root, searching), {
        at: now,
        identity,
      });
    }
    return root;
  });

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
        const searchedAt = searches.get(indexKey)?.at;
        const idleLimitMillis = mode === "passive" ? passiveRefreshActiveMillis : indexIdleMillis;
        if (
          searchedAt === undefined ||
          (yield* Clock.currentTimeMillis) - searchedAt >= idleLimitMillis
        ) {
          searches.delete(indexKey);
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

  const browse: WorkspaceEntries["Service"]["browse"] = Effect.fn("WorkspaceEntries.browse")(
    function* (input) {
      const resolvedInputPath = yield* resolveBrowseTarget(input, path);
      const endsWithSeparator = /[\\/]$/.test(input.partialPath) || input.partialPath === "~";
      const parentPath = endsWithSeparator ? resolvedInputPath : path.dirname(resolvedInputPath);
      const prefix = endsWithSeparator ? "" : path.basename(resolvedInputPath);

      const dirents = yield* Effect.tryPromise({
        try: () => NodeFSP.readdir(parentPath, { withFileTypes: true }),
        catch: (cause) =>
          new WorkspaceEntriesReadDirectoryError({
            cwd: input.cwd,
            partialPath: input.partialPath,
            parentPath,
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) => {
            const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
            return code === "EACCES" || code === "EPERM";
          },
          () => Effect.succeed([]),
        ),
      );

      const showHidden = endsWithSeparator || prefix.startsWith(".");
      const lowerPrefix = prefix.toLowerCase();
      const entries: Array<{ readonly name: string; readonly fullPath: string }> = [];
      const symlinkCandidates: Array<{ readonly name: string; readonly fullPath: string }> = [];
      for (const dirent of dirents) {
        if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
        // Project workspace roots are trimmed on decode, so a trailing-space folder would add a different path.
        if (
          !dirent.name.toLowerCase().startsWith(lowerPrefix) ||
          (!showHidden && dirent.name.startsWith(".")) ||
          dirent.name.trimEnd() !== dirent.name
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
            Effect.promise(() => statSymlinkTarget(candidate)).pipe(
              Effect.timeoutOption(SYMLINK_TARGET_STAT_TIMEOUT),
              Effect.map(Option.getOrNull),
            ),
          { concurrency: MAX_PENDING_SYMLINK_TARGET_STATS },
        );
        for (const candidate of resolvedSymlinks) {
          if (candidate !== null) entries.push(candidate);
        }
      }

      const compare = new Intl.Collator(undefined, { numeric: true }).compare;
      return {
        parentPath,
        entries: entries.toSorted((left, right) => compare(left.name, right.name)),
      };
    },
  );

  const search: WorkspaceEntries["Service"]["search"] = Effect.fn("WorkspaceEntries.search")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd, "paths");
      const normalizedQuery = input.query.trim().replace(PATH_QUERY_PREFIX_PATTERN, "");
      const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths");
      const result = yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        if (hostPlatform !== "darwin") {
          return yield* searchIndex.search(
            normalizedQuery,
            input.limit,
            input.kind,
            input.imageOnly,
          );
        }
        const queryVariants = searchQueryVariants(normalizedQuery);
        if (queryVariants.length === 1) {
          return yield* searchIndex.search(
            queryVariants[0]!,
            input.limit,
            input.kind,
            input.imageOnly,
          );
        }
        const results = yield* Effect.forEach(
          queryVariants,
          (query) => searchIndex.search(query, input.limit, input.kind, input.imageOnly),
          { concurrency: 1 },
        );
        const candidates = new Map<
          string,
          { readonly entry: ProjectEntry; readonly score: number; readonly order: number }
        >();
        let order = 0;
        for (const searchResult of results) {
          for (const entry of searchResult.entries) {
            const key = normalizeComparablePath(entry.path);
            const candidate = {
              entry,
              score: Math.min(...queryVariants.map((query) => scoreSearchEntry(entry, query))),
              order: order++,
            };
            const existing = candidates.get(key);
            if (
              existing === undefined ||
              candidate.score < existing.score ||
              (candidate.score === existing.score && candidate.order < existing.order)
            ) {
              candidates.set(key, candidate);
            }
          }
        }
        const ranked = [...candidates.values()].toSorted(
          (left, right) => left.score - right.score || left.order - right.order,
        );
        return {
          entries: ranked.slice(0, input.limit).map((candidate) => candidate.entry),
          truncated:
            results.some((searchResult) => searchResult.truncated) || ranked.length > input.limit,
        };
      }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
      const normalizedResult = normalizeProjectEntriesResult(result);
      if (input.kind === "directory" || input.imageOnly) return normalizedResult;
      const worktreeFiles = yield* findNestedWorktreeFiles(
        normalizedCwd,
        input.query,
        normalizedResult.entries,
      );
      if (worktreeFiles.length === 0) return normalizedResult;
      const entries = [...worktreeFiles, ...normalizedResult.entries];
      return normalizeProjectEntriesResult({
        entries: entries.slice(0, input.limit),
        truncated: normalizedResult.truncated || entries.length > input.limit,
      });
    },
  );

  // The index skips gitignored folders, where agents often put worktrees (`.worktrees/x`).
  // A path relative to such a worktree is found only when it names an existing file exactly.
  const findNestedWorktreeFiles = Effect.fn("WorkspaceEntries.findNestedWorktreeFiles")(function* (
    cwd: string,
    query: string,
    indexed: ReadonlyArray<ProjectEntry>,
  ) {
    // Like the index query, ./src/a.ts names src/a.ts. Only Windows treats \ as a separator.
    const trimmed = query.trim();
    const hostPath = (yield* HostProcess.isWindows) ? trimmed.replaceAll("\\", "/") : trimmed;
    const relativePath = hostPath.replace(/^(?:\.\/)+/, "");
    const isIndexed = (filePath: string) => {
      const comparable = normalizeComparablePath(filePath);
      return indexed.some((entry) => {
        const indexedPath = normalizeComparablePath(entry.path);
        return (
          entry.kind === "file" &&
          (indexedPath === comparable || indexedPath.endsWith(`/${comparable}`))
        );
      });
    };
    if (
      !relativePath.includes("/") ||
      relativePath.endsWith("/") ||
      path.isAbsolute(relativePath) ||
      isWindowsAbsolutePath(relativePath) ||
      relativePath.split("/").some((segment) => segment === "..") ||
      isIndexed(relativePath)
    ) {
      return [];
    }
    if (yield* Effect.promise(() => isPlainMainCheckout(cwd))) return [];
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
        .pipe(Effect.orElseSucceed(() => undefined));
    // Only NUL framing keeps a newline in a worktree path. Pre-2.36 Git rejects `-z` as a usage
    // error (129); outside a repository both forms exit 128, so only a usage error retries.
    const framed = yield* listWorktrees(["-z"]);
    const plain = framed?.exitCode === 129 ? yield* listWorktrees([]) : undefined;
    const listed =
      framed?.exitCode === 0
        ? framed.stdout
        : plain?.exitCode === 0
          ? plain.stdout.replaceAll("\n", "\0")
          : undefined;
    if (listed === undefined) return [];
    const realCwd = yield* Effect.promise(() => NodeFSP.realpath(cwd).catch(() => cwd));
    const worktreeRoots = listed.split("\0\0").flatMap((record) => {
      const fields = record.split("\0");
      const worktree = fields.find((field) => field.startsWith("worktree "));
      // A `prunable` record's directory is gone; another checkout may now sit there.
      if (worktree === undefined || fields.some((field) => field.startsWith("prunable"))) return [];
      const root = worktree.slice("worktree ".length);
      const relativeRoot = path.relative(
        normalizeComparablePath(realCwd),
        normalizeComparablePath(root),
      );
      return relativeRoot === "" ||
        relativeRoot === ".." ||
        relativeRoot.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeRoot)
        ? []
        : [relativeRoot.split(path.sep).join("/")];
    });
    const isFile = (candidate: string) =>
      Effect.promise(async () => {
        const filesystemPath = normalizeFilesystemPath(candidate);
        const stat = await NodeFSP.stat(path.join(realCwd, filesystemPath)).catch(() => null);
        return stat?.isFile() ? filesystemPath : null;
      });
    const findFiles = Effect.fnUntraced(function* (filePath: string) {
      // A pasted workspace-relative path may already name the worktree. A checkout can also
      // hold a directory of its own name, so a miss still searches inside each worktree.
      const comparableFilePath = normalizeComparablePath(filePath);
      const directFile = worktreeRoots.some((root) =>
        comparableFilePath.startsWith(`${normalizeComparablePath(root)}/`),
      )
        ? yield* isFile(filePath)
        : null;
      if (directFile !== null) {
        return [{ path: directFile, kind: "file" } satisfies ProjectEntry];
      }
      const matches = yield* Effect.forEach(
        worktreeRoots,
        (root) => isFile(`${root}/${filePath}`),
        { concurrency: "unbounded" },
      );
      return matches
        .filter((candidate) => candidate !== null)
        .map((candidate): ProjectEntry => ({ path: candidate, kind: "file" }));
    });
    const files = yield* findFiles(relativePath);
    // A colon can be part of a filename, so `:line:column` is dropped only when that finds nothing.
    const { path: unpositionedPath } = splitFilePathPosition(relativePath);
    if (files.length > 0 || unpositionedPath === relativePath || isIndexed(unpositionedPath)) {
      return files;
    }
    return yield* findFiles(unpositionedPath);
  });

  const searchContents: WorkspaceEntries["Service"]["searchContents"] = Effect.fn(
    "WorkspaceEntries.searchContents",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd, "content");
    const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "content");
    return yield* Effect.gen(function* () {
      const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
      return yield* searchIndex.searchContents(input);
    }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
  });

  const list: WorkspaceEntries["Service"]["list"] = Effect.fn("WorkspaceEntries.list")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(
        input.cwd,
        input.directoryPath === undefined ? "paths" : undefined,
      );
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
                // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- already batched; resolveSymlinkKind shares this async function's memoized realpaths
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
          return normalizeProjectEntriesResult({
            entries: entries.map((entry) => ({ ...entry, ignored: true })),
            truncated: false,
          });
        }
        // check-ignore reads each path as a glob pathspec when it looks for tracked files, so
        // `[id]/page.tsx` counts as tracked when `i/page.tsx` is. status takes literal pathspecs.
        const isGlobPath = (entryPath: string) => /[*?[\\]/.test(entryPath);
        const ignored = new Set<string>();
        let plainPaths: string[] = [];
        let plainFileCount = 0;
        for (const entry of entries) {
          if (isGlobPath(entry.path)) continue;
          plainPaths.push(entry.path);
          if (entry.kind === "file") plainFileCount++;
        }
        // check-ignore scans the index per path. A single glob lists only direct tracked files,
        // even at the root. Keep the index for the rest: it can hold skip-worktree .gitignore files.
        if (!throughSymlink && plainFileCount >= MIN_FILES_FOR_TRACKED_LOOKUP) {
          const pathspec = directoryGitPath ? `:(glob)${directoryGitPath}/*` : ":(glob)*";
          const tracked = yield* vcsProcess
            .run({
              operation: "WorkspaceEntries.list",
              command: "git",
              args: ["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--", pathspec],
              cwd: path.join(normalizedCwd, gitRoot),
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              maxOutputBytes: 1024 * 1024,
              outputMode: "error",
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          if (tracked?.exitCode === 0 && !tracked.stdoutInvalidUtf8) {
            const trackedPaths = new Set(tracked.stdout.split("\0"));
            plainPaths = plainPaths.filter((p) => !trackedPaths.has(p.slice(gitPrefix.length)));
          }
        }
        for (let offset = 0; offset < plainPaths.length; offset += IGNORE_CHECK_CHUNK_SIZE) {
          const result = yield* checkIgnore(
            plainPaths.slice(offset, offset + IGNORE_CHECK_CHUNK_SIZE),
          );
          if (!result || (result.exitCode !== 0 && result.exitCode !== 1)) break;
          for (const ignoredPath of result.stdout.split("\0")) {
            ignored.add(gitPrefix + ignoredPath.replace(/^\.\//, ""));
          }
        }
        // Pathspecs go in arguments, so batches stay well under Windows' command-line limit.
        const globBatches: Array<Array<string>> = [];
        let batchLength = Infinity;
        for (const entry of entries) {
          if (!isGlobPath(entry.path)) continue;
          const gitPath = entry.path.slice(gitPrefix.length);
          if (batchLength + gitPath.length > 16_000) {
            globBatches.push([]);
            batchLength = 0;
          }
          globBatches.at(-1)?.push(gitPath);
          batchLength += gitPath.length + 1;
        }
        // status prints paths from the repository root, while pathspecs are read from cwd.
        const statusPrefix =
          globBatches.length === 0
            ? undefined
            : yield* vcsProcess
                .run({
                  operation: "WorkspaceEntries.list",
                  command: "git",
                  args: ["rev-parse", "--show-prefix"],
                  cwd: path.join(normalizedCwd, gitRoot),
                  allowNonZeroExit: true,
                  timeoutMs: 10_000,
                })
                .pipe(
                  Effect.map((result) =>
                    result.exitCode === 0 ? result.stdout.replace(/\n$/, "") : undefined,
                  ),
                  Effect.orElseSucceed(() => undefined),
                );
        for (const batch of globBatches) {
          if (statusPrefix === undefined) break;
          // `matching` reports a folder as `name/` only when a rule matches the folder itself.
          const result = yield* vcsProcess
            .run({
              operation: "WorkspaceEntries.list",
              command: "git",
              args: [
                "--no-optional-locks",
                "--literal-pathspecs",
                "-c",
                "core.fsmonitor=false",
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--ignored=matching",
                // status.showUntrackedFiles=no would otherwise reject --ignored.
                "--untracked-files=normal",
                "--",
                ...batch,
              ],
              cwd: path.join(normalizedCwd, gitRoot),
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              maxOutputBytes: 16 * 1024 * 1024,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          // A cut-off answer cannot say which paths are missing from it, so leave them unlabelled.
          if (!result || result.exitCode !== 0 || result.stdoutTruncated) continue;
          const ignoredPaths = new Set(
            result.stdout
              .split("\0")
              .filter((record) => record.startsWith(`!! ${statusPrefix}`))
              .map((record) => record.slice(3 + statusPrefix.length)),
          );
          // A matching folder must be the entry itself or one of its parents.
          for (const gitPath of batch) {
            let ignoredEntry = ignoredPaths.has(gitPath) || ignoredPaths.has(`${gitPath}/`);
            for (
              let slash = gitPath.indexOf("/");
              !ignoredEntry && slash >= 0;
              slash = gitPath.indexOf("/", slash + 1)
            ) {
              ignoredEntry = ignoredPaths.has(gitPath.slice(0, slash + 1));
            }
            if (ignoredEntry) {
              ignored.add(gitPrefix + gitPath);
            }
          }
        }
        return normalizeProjectEntriesResult({
          entries: entries.map((entry) =>
            ignored.has(entry.path) ? { ...entry, ignored: true } : entry,
          ),
          truncated: false,
        });
      }
      const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths");
      return normalizeProjectEntriesResult(
        yield* Effect.gen(function* () {
          const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
          return yield* searchIndex.list();
        }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey))),
      );
    },
  );

  const listIgnoredFiles: WorkspaceEntries["Service"]["listIgnoredFiles"] = Effect.fn(
    "WorkspaceEntries.listIgnoredFiles",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
    // Filter while streaming so files past any output size stay reachable by search,
    // and keep only the first paths in sort order to bound memory.
    const query = input.query?.toLowerCase() ?? "";
    let paths: Array<string> = [];
    let truncated = false;
    let pending = Buffer.alloc(0);
    const keepSmallest = () => {
      paths = paths.toSorted();
      if (paths.length > IGNORED_FILES_LIMIT) {
        truncated = true;
        paths = paths.slice(0, IGNORED_FILES_LIMIT);
      }
    };
    const onStdoutChunk = (chunk: Uint8Array) => {
      const buffer = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
      let start = 0;
      for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0, start)) {
        const entry = buffer.toString("utf8", start, end);
        start = end + 1;
        if (entry.length > 0 && !entry.endsWith("/") && entry.toLowerCase().includes(query)) {
          paths.push(entry);
          if (paths.length > IGNORED_FILES_LIMIT * 4) keepSmallest();
        }
      }
      pending = buffer.subarray(start);
    };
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
        maxOutputBytes: 1,
        outputMode: "truncate",
        onStdoutChunk,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (!result || result.exitCode !== 0) return { files: [], truncated: false };
    keepSmallest();
    const files = yield* Effect.forEach(
      paths,
      (relativePath) =>
        Effect.promise(async () => {
          // lstat: following a link could stall on a slow or remote target.
          const stat = await NodeFSP.lstat(path.join(normalizedCwd, relativePath)).catch(
            () => null,
          );
          return stat?.isFile() ? { path: relativePath, byteLength: stat.size } : null;
        }),
      { concurrency: "unbounded" },
    );
    return {
      files: files.filter((file) => file !== null),
      truncated,
    };
  });

  return WorkspaceEntries.of({ browse, list, listIgnoredFiles, refresh, search, searchContents });
});

export const layer = Layer.effect(WorkspaceEntries, make).pipe(
  Layer.provide(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer),
  Layer.provide(VcsProcess.layer),
);
