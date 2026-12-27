// @effect-diagnostics nodeBuiltinImport:off
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type { FilesystemBrowseInput, FilesystemBrowseResult } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isExplicitRelativePath, isWindowsAbsolutePath } from "@t3tools/shared/path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type * as VcsProcess from "../vcs/VcsProcess.ts";
import { resolveBrowseRepositoryRoot } from "./browseRepositoryRoot.ts";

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
    repositoryRoot: Schema.optional(Schema.String),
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

// A link to an unresponsive network share must not hold up the local entries beside it.
const SYMLINK_TARGET_STAT_TIMEOUT = Duration.seconds(1);
// A timed-out stat cannot be cancelled and keeps a libuv worker (4 by default) busy,
// so cap target stats in flight to leave most of the pool to other fs work.
const MAX_PENDING_SYMLINK_TARGET_STATS = 2;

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
  const home = yield* HostProcess.HomeDirectory;
  if (!isExplicitRelativePath(input.partialPath)) {
    return path.resolve(expandHomePath(input.partialPath, home));
  }
  if (!input.cwd) {
    return yield* new WorkspaceEntriesCurrentProjectRequiredError({
      partialPath: input.partialPath,
    });
  }
  return path.resolve(expandHomePath(input.cwd, home), input.partialPath);
});

const readBrowseDirents = (
  input: FilesystemBrowseInput,
  parentPath: string,
  path: Path.Path,
  vcsProcess: VcsProcess.VcsProcess["Service"],
) =>
  Effect.tryPromise({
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
      () => Effect.succeed<ReadonlyArray<NodeFS.Dirent>>([]),
    ),
    Effect.catchIf(
      (error) => error.pathMissing,
      (error) =>
        resolveBrowseRepositoryRoot({
          targetDirectoryPath: parentPath,
          knownExists: false,
          path,
          vcsProcess,
        }).pipe(
          Effect.flatMap((repositoryRoot) =>
            Effect.fail(
              repositoryRoot === undefined
                ? error
                : new WorkspaceEntriesReadDirectoryError({
                    cwd: error.cwd,
                    partialPath: error.partialPath,
                    parentPath: error.parentPath,
                    repositoryRoot,
                    cause: error.cause,
                  }),
            ),
          ),
        ),
    ),
  );

function partitionDirectoryCandidates(
  dirents: ReadonlyArray<NodeFS.Dirent>,
  parentPath: string,
  prefix: string,
  showHidden: boolean,
  path: Path.Path,
) {
  const lowerPrefix = prefix.toLowerCase();
  const entries: Array<{ readonly name: string; readonly fullPath: string }> = [];
  const symlinks: Array<{ readonly name: string; readonly fullPath: string }> = [];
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
    if (dirent.isDirectory()) entries.push({ name: dirent.name, fullPath });
    else symlinks.push({ name: dirent.name, fullPath });
  }
  return { entries, symlinks };
}

function makeSymlinkDirectoryResolver() {
  let pendingStats = 0;
  const statTarget = (candidate: { readonly name: string; readonly fullPath: string }) => {
    if (pendingStats >= MAX_PENDING_SYMLINK_TARGET_STATS) return Promise.resolve(null);
    pendingStats++;
    return NodeFSP.stat(candidate.fullPath)
      .then(
        (stats) => (stats.isDirectory() ? candidate : null),
        () => null,
      )
      .finally(() => {
        pendingStats--;
      });
  };
  return (symlinks: ReadonlyArray<{ readonly name: string; readonly fullPath: string }>) =>
    symlinks.length === 0
      ? Effect.succeed<ReadonlyArray<{ readonly name: string; readonly fullPath: string }>>([])
      : Effect.forEach(
          symlinks,
          (candidate) =>
            Effect.promise(() => statTarget(candidate)).pipe(
              Effect.timeoutOption(SYMLINK_TARGET_STAT_TIMEOUT),
              Effect.map(Option.getOrNull),
            ),
          { concurrency: MAX_PENDING_SYMLINK_TARGET_STATS },
        ).pipe(Effect.map((resolved) => resolved.filter((entry) => entry !== null)));
}

export function makeWorkspaceDirectoryBrowser(deps: {
  readonly path: Path.Path;
  readonly vcsProcess: VcsProcess.VcsProcess["Service"];
}) {
  const resolveSymlinkDirectories = makeSymlinkDirectoryResolver();

  return Effect.fn("WorkspaceEntries.browse")(function* (
    input: FilesystemBrowseInput,
  ): Effect.fn.Return<FilesystemBrowseResult, WorkspaceEntriesBrowseError> {
    const resolvedInputPath = yield* resolveBrowseTarget(input, deps.path);
    const endsWithSeparator = /[\\/]$/.test(input.partialPath) || input.partialPath === "~";
    const parentPath = endsWithSeparator ? resolvedInputPath : deps.path.dirname(resolvedInputPath);
    const prefix = endsWithSeparator ? "" : deps.path.basename(resolvedInputPath);
    const dirents = yield* readBrowseDirents(input, parentPath, deps.path, deps.vcsProcess);
    const { entries, symlinks } = partitionDirectoryCandidates(
      dirents,
      parentPath,
      prefix,
      endsWithSeparator || prefix.startsWith("."),
      deps.path,
    );
    entries.push(...(yield* resolveSymlinkDirectories(symlinks)));
    const repositoryRoot = yield* resolveBrowseRepositoryRoot({
      targetDirectoryPath: parentPath,
      knownExists: true,
      path: deps.path,
      vcsProcess: deps.vcsProcess,
    });
    const compare = new Intl.Collator(undefined, { numeric: true }).compare;
    return {
      parentPath,
      entries: entries.toSorted((left, right) => compare(left.name, right.name)),
      ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
    };
  });
}
