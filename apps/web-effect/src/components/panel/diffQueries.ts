import { summarizeChangedFiles } from "@t3tools/shared/changedFileKind";
import { refSearchMatches, sanitizeNewRefName } from "@t3tools/shared/git";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import { EnvironmentThreads } from "@t3tools/client-runtime/state/threads";
import {
  deriveTurnRepositoryChanges,
  threadChangedRepositories,
} from "@t3tools/client-runtime/state/thread-repositories";
import * as Query from "effect/ui/Query";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as FilesApi from "../../services/FilesApi.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { failureReason } from "../../lib/failureReason.ts";
import { PatchFile } from "../../domain/patch.ts";
import { environmentRouter } from "../../queries/environment.ts";

// The Diff panel's reads, cached across panel reopens as apps/web's review atoms are: a preview
// is served at once and revalidated after 5 seconds, a file patch is kept until a new preview.
// One cache serves every environment, so each read names its environment.

const GitSource = Schema.Literals(["working-tree", "branch-range", "commit"]);

export const DiffRead = Schema.Struct({
  files: Schema.Array(PatchFile),
  truncated: Schema.Boolean,
  patchesDeferred: Schema.Boolean,
  fileStats: Schema.Boolean,
  baseRef: Schema.NullOr(Schema.String),
  headRef: Schema.NullOr(Schema.String),
  mergeBase: Schema.NullOr(Schema.String),
  completionToken: Schema.NullOr(Schema.String),
  /** Which read this is; a file patch read under another revision is stale. */
  revision: Schema.String,
});
export type DiffRead = typeof DiffRead.Type;

const comparison = {
  environmentId: EnvironmentId,
  cwd: Schema.String,
  source: GitSource,
  ignoreWhitespace: Schema.Boolean,
  baseRef: Schema.String,
  commitSha: Schema.String,
};

/** Runs `f` against the FilesApi of the environment a read names. */
const filesIn = Effect.map(
  environmentRouter<FilesApi.FilesApi>(),
  (route) =>
    <A, E>(
      environmentId: EnvironmentId,
      f: (files: FilesApi.FilesApi["Service"]) => Effect.Effect<A, E>,
    ) =>
      route.effect(environmentId, Effect.flatMap(FilesApi.FilesApi, f)),
);

const withRevision = <A extends object>(read: A) =>
  Effect.map(Clock.currentTimeMillis, (now) => ({ ...read, revision: String(now) }));

/** A git comparison's file list; `trackedOnly` leaves the untracked files to `GitDiffCompletion`. */
export class GitDiffQuery extends Query.Service<GitDiffQuery>()("t3/panel/GitDiff", {
  args: { ...comparison, trackedOnly: Schema.Boolean },
  success: DiffRead,
  error: FilesApi.FilesRequestError,
  staleTime: "5 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const inEnvironment = yield* filesIn;
      return ({ environmentId, baseRef, commitSha, ...input }) =>
        inEnvironment(environmentId, (files) =>
          files.getGitDiff({
            ...input,
            ...(baseRef ? { baseRef } : {}),
            ...(commitSha ? { commitSha } : {}),
          }),
        ).pipe(Effect.flatMap(withRevision));
    }),
  );
}

/**
 * The branch comparison the Diff panel opens on, summed: the details card's Changes totals read
 * it through the panel's own cache entry, so opening the panel after it shows at once. Null when
 * the read has no file stats.
 */
export const branchDiffTotals = (input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  /** The panel's picked base; empty for the server's default. */
  readonly baseRef: string;
  readonly ignoreWhitespace: boolean;
}) =>
  GitDiffQuery.get({
    ...input,
    source: "branch-range",
    commitSha: "",
    trackedOnly: false,
  }).pipe(
    Effect.map((read) => {
      if (!read.fileStats) return null;
      let insertions = 0;
      let deletions = 0;
      for (const file of read.files) {
        insertions += file.additions;
        deletions += file.deletions;
      }
      return {
        insertions,
        deletions,
        baseRef: read.baseRef,
        breakdown: summarizeChangedFiles(read.files),
      };
    }),
  );

export const invalidateBranchDiffTotals = (input: Parameters<typeof branchDiffTotals>[0]) =>
  GitDiffQuery.invalidate({ ...input, source: "branch-range", commitSha: "", trackedOnly: false });

/** The untracked files joined to a tracked-only read; a token names one read, so it never ages. */
export class GitDiffCompletion extends Query.Service<GitDiffCompletion>()(
  "t3/panel/GitDiffCompletion",
  {
    args: { ...comparison, completionToken: Schema.String, revision: Schema.String },
    success: DiffRead,
    error: FilesApi.FilesRequestError,
    staleTime: "Infinity",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const inEnvironment = yield* filesIn;
      return ({ environmentId, baseRef, commitSha, revision, ...input }) =>
        inEnvironment(environmentId, (files) =>
          files.getGitDiff({
            ...input,
            ...(baseRef ? { baseRef } : {}),
            ...(commitSha ? { commitSha } : {}),
          }),
        ).pipe(Effect.map((read) => ({ ...read, revision })));
    }),
  );
}

// apps/web lists a diff's files by path, numbers in natural order.
const pathCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const orderFiles = (files: ReadonlyArray<PatchFile>) =>
  files.toSorted((left, right) => pathCollator.compare(left.path, right.path));

/**
 * A read as the cache's watch of it goes: a kept value while it refetches, then the fresh one.
 * It ends once the entry settles. A failure after a value is dropped; that value stays shown.
 */
const settledValues = <A, E, R>(
  changes: Stream.Stream<AsyncResult.AsyncResult<A, E>, never, R>,
): Stream.Stream<A, E, R> =>
  Stream.suspend(() => {
    let shown = false;
    return changes.pipe(
      Stream.takeUntil((result) => !result.waiting && !AsyncResult.isInitial(result)),
      Stream.flatMap((result) => {
        if (AsyncResult.isSuccess(result)) {
          shown = true;
          return Stream.succeed(result.value);
        }
        return AsyncResult.isFailure(result) && !result.waiting && !shown
          ? Stream.failCause(result.cause)
          : Stream.empty;
      }),
      Stream.changes,
    );
  });

export const GitComparison = Schema.Struct(comparison);
export type GitComparison = typeof GitComparison.Type;

export const GitDiffPreview = Schema.Struct({
  ...DiffRead.fields,
  /** The untracked files could not be read, so the tracked changes are all this shows. */
  untrackedFailed: Schema.Boolean,
});
export type GitDiffPreview = typeof GitDiffPreview.Type;

type PreviewReads = Query.Cache | GitDiffQuery | GitDiffCompletion;

/**
 * The Diff panel's read of a git comparison, files in the panel's order. A first read shows the
 * tracked changes, then the untracked files join them. Once a complete read showed, a reread is
 * whole, as apps/web keeps its last complete preview rather than one missing the untracked files.
 * The stream ends with its complete read, so a panel opened again revalidates it.
 */
export class GitDiffStream extends Query.StreamService<GitDiffStream>()("t3/panel/GitDiffPreview", {
  args: comparison,
  success: GitDiffPreview,
  error: FilesApi.FilesRequestError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const reads = yield* Effect.context<GitDiffQuery | GitDiffCompletion>();
      return (compared) =>
        Stream.unwrap(
          Effect.gen(function* (): Effect.gen.Return<
            Stream.Stream<GitDiffPreview, FilesApi.FilesRequestError, PreviewReads>,
            FilesApi.FilesRequestError,
            PreviewReads
          > {
            const previous = Option.getOrNull(
              AsyncResult.value(yield* GitDiffStream.peek(compared)),
            );
            // A new read's file patches are read again; shown ones stay until theirs arrive.
            let shownRevision = previous?.revision ?? null;
            const show = (read: DiffRead, untrackedFailed = false) => {
              const preview = { ...read, files: orderFiles(read.files), untrackedFailed };
              if (read.revision === shownRevision) return Effect.succeed(preview);
              shownRevision = read.revision;
              return Effect.as(FilePatchQuery.invalidate(), preview);
            };
            const whole = { ...compared, trackedOnly: false };
            // A whole read someone already made, such as the details card's, shows at once.
            if (previous === null && AsyncResult.isSuccess(yield* GitDiffQuery.peek(whole))) {
              return settledValues(GitDiffQuery.changes(whole)).pipe(
                Stream.mapEffect((read) => show(read)),
              );
            }
            if (
              compared.source === "commit" ||
              (previous !== null && previous.completionToken === null)
            ) {
              return Stream.fromEffect(
                Effect.flatMap(GitDiffQuery.get(whole), (read) => show(read)),
              );
            }
            const tracked = yield* GitDiffQuery.get({ ...compared, trackedOnly: true });
            const token = tracked.completionToken;
            if (token === null) return Stream.fromEffect(show(tracked));
            const completed = GitDiffCompletion.get({
              ...compared,
              completionToken: token,
              revision: tracked.revision,
            }).pipe(
              Effect.flatMap((read) => show(read)),
              // Tracked changes already shown stay; only the untracked files are missing.
              Effect.catch((error) =>
                tracked.files.length > 0 ? show(tracked, true) : Effect.fail(error),
              ),
            );
            return Stream.concat(Stream.fromEffect(show(tracked)), Stream.fromEffect(completed));
          }),
        ).pipe(Stream.provideContext(reads));
    }),
  );
}

/** Reads a comparison again, past every cached read it is made of. */
export const refreshGitDiff = Effect.fn("refreshGitDiff")(function* (compared: GitComparison) {
  yield* GitDiffQuery.invalidate({ ...compared, trackedOnly: true });
  yield* GitDiffQuery.invalidate({ ...compared, trackedOnly: false });
  yield* GitDiffStream.invalidate(compared);
});

export class TurnDiffQuery extends Query.Service<TurnDiffQuery>()("t3/panel/TurnDiff", {
  args: {
    environmentId: EnvironmentId,
    threadId: ThreadId,
    fromTurnCount: Schema.Number,
    toTurnCount: Schema.Number,
    ignoreWhitespace: Schema.Boolean,
  },
  success: FilesApi.TurnDiff,
  error: FilesApi.FilesRequestError,
  staleTime: "1 minute",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const inEnvironment = yield* filesIn;
      return ({ environmentId, ...input }) =>
        inEnvironment(environmentId, (files) => files.getTurnDiff(input)).pipe(
          Effect.map((diff) => ({ ...diff, files: orderFiles(diff.files) })),
        );
    }),
  );
}

/** A repository a thread's Git scopes can read, as apps/web's `ThreadGitRepository`. */
export const GitRepositoryChoice = Schema.Struct({
  repositoryPath: Schema.String,
  name: Schema.String,
  cwd: Schema.String,
});
export type GitRepositoryChoice = typeof GitRepositoryChoice.Type;

/**
 * What the Diff panel reads of its thread from the client's synced state, as apps/web's panel
 * reads the thread shell, its project and its projection.
 */
export const ThreadDiffContext = Schema.Struct({
  projectId: Schema.NullOr(ProjectId),
  projectTitle: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  /** The project tracks folders, so a Git scope can read its repositories. */
  tracksFolders: Schema.Boolean,
  repositoryIdentity: Schema.NullOr(RepositoryIdentity),
  /** The repositories the thread changed, most recently changed first. */
  changedRepositories: Schema.Array(GitRepositoryChoice),
  /** A turn changed a tracked repository. */
  hasRepositoryChanges: Schema.Boolean,
});
export type ThreadDiffContext = typeof ThreadDiffContext.Type;

const NO_THREAD_CONTEXT: ThreadDiffContext = {
  projectId: null,
  projectTitle: null,
  worktreePath: null,
  tracksFolders: false,
  repositoryIdentity: null,
  changedRepositories: [],
  hasRepositoryChanges: false,
};

/**
 * The thread's project and repositories, following the environment's shell and the thread's
 * projection. Nothing known where that sync isn't running (play tests).
 */
export class ThreadDiffContextQuery extends Query.StreamService<ThreadDiffContextQuery>()(
  "t3/panel/ThreadDiffContext",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: ThreadDiffContext,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const shells = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
      const threads = yield* Effect.serviceOption(EnvironmentThreads.EnvironmentThreads);
      return ({ environmentId, threadId }) => {
        if (Option.isNone(shells) || Option.isNone(threads)) return Stream.make(NO_THREAD_CONTEXT);
        const shell = shells.value.changes(environmentId).pipe(
          Stream.map((state) => Option.getOrNull(state.snapshot)),
          Stream.changes,
        );
        const projection = threads.value.changes({ environmentId, threadId }).pipe(
          Stream.map((state) => Option.getOrNull(state.data)),
          Stream.changesWith(
            (left, right) =>
              left?.checkpoints === right?.checkpoints &&
              left?.checkpointScopes === right?.checkpointScopes,
          ),
        );
        return Stream.zipLatest(shell, projection).pipe(
          Stream.map(([snapshot, data]): ThreadDiffContext => {
            const thread = snapshot?.threads.find((entry) => entry.id === threadId);
            const project =
              thread === undefined
                ? undefined
                : snapshot?.projects.find((entry) => entry.id === thread.projectId);
            return {
              projectId: thread?.projectId ?? null,
              projectTitle: project?.title ?? null,
              worktreePath: thread?.worktreePath ?? null,
              tracksFolders: (project?.trackedFolders?.length ?? 0) > 0,
              repositoryIdentity: project?.repositoryIdentity ?? null,
              changedRepositories:
                data === null
                  ? []
                  : threadChangedRepositories(data).map(({ repositoryPath, name, cwd }) => ({
                      repositoryPath,
                      name,
                      cwd,
                    })),
              hasRepositoryChanges: data !== null && deriveTurnRepositoryChanges(data).size > 0,
            };
          }),
          Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
        );
      };
    }),
  );
}

/**
 * The repositories besides the thread's folder a Git scope can read: a worktree thread's task
 * folder's, or the project's tracked ones for a thread in the project folder.
 */
export class ReachableRepositoriesQuery extends Query.Service<ReachableRepositoriesQuery>()(
  "t3/panel/ReachableRepositories",
  {
    args: {
      environmentId: EnvironmentId,
      projectId: ProjectId,
      /** Empty for a thread in the project folder. */
      worktreePath: Schema.String,
    },
    success: FilesApi.ReachableRepositories,
    error: FilesApi.FilesRequestError,
    staleTime: "5 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const inEnvironment = yield* filesIn;
      return ({ environmentId, projectId, worktreePath }) =>
        inEnvironment(
          environmentId,
          (files): Effect.Effect<FilesApi.ReachableRepositories, FilesApi.FilesRequestError> =>
            worktreePath.length > 0
              ? Effect.map(files.taskFolder({ worktreePath }), (taskFolder) => ({
                  taskFolder,
                  folders: null,
                }))
              : Effect.map(files.listFolders({ projectId }), (folders) => ({
                  taskFolder: null,
                  folders,
                })),
        );
    }),
  );
}

export class FilePatchQuery extends Query.Service<FilePatchQuery>()("t3/panel/FilePatch", {
  args: {
    ...comparison,
    mergeBase: Schema.String,
    path: Schema.String,
    previousPath: Schema.NullOr(Schema.String),
    reviewChangeType: Schema.String,
    /** The lines the file list counts, which size a read of several files. */
    additions: Schema.Number,
    deletions: Schema.Number,
  },
  success: Schema.Struct({ diffStr: Schema.String, truncated: Schema.Boolean }),
  error: FilesApi.FilePatchError,
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const inEnvironment = yield* filesIn;
      return ({
        environmentId,
        path,
        previousPath,
        reviewChangeType,
        additions,
        deletions,
        ...input
      }) =>
        inEnvironment(environmentId, (files) =>
          files.getGitDiffFilePatch({
            cwd: input.cwd,
            source: input.source,
            ignoreWhitespace: input.ignoreWhitespace,
            ...(input.baseRef ? { baseRef: input.baseRef } : {}),
            ...(input.commitSha ? { commitSha: input.commitSha } : {}),
            ...(input.mergeBase ? { mergeBase: input.mergeBase } : {}),
            file: {
              path,
              previousPath,
              additions,
              deletions,
              ...(reviewChangeType ? { reviewChangeType } : {}),
            },
          }),
        );
    }),
  );
}

export class BranchCommitsQuery extends Query.Service<BranchCommitsQuery>()(
  "t3/panel/BranchCommits",
  {
    args: { environmentId: EnvironmentId, cwd: Schema.String, baseRef: Schema.String },
    success: Schema.Struct({
      commits: Schema.Array(FilesApi.BranchCommit),
      /** The server listed only the latest commits. */
      truncated: Schema.Boolean,
    }),
    error: FilesApi.FilesRequestError,
    staleTime: "5 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const inEnvironment = yield* filesIn;
      return ({ environmentId, cwd, baseRef }) =>
        inEnvironment(environmentId, (files) =>
          files.listBranchCommits({ cwd, ...(baseRef.length > 0 ? { baseRef } : {}) }),
        );
    }),
  );
}

/** A comparison target: a local branch and its remote counterpart, or one of the two alone. */
export const BaseRefChoice = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  local: Schema.NullOr(Schema.String),
  remote: Schema.NullOr(Schema.String),
});
export type BaseRefChoice = typeof BaseRefChoice.Type;

const VcsRefRow = Schema.Struct({ name: Schema.String, remoteName: Schema.NullOr(Schema.String) });
type VcsRefRow = typeof VcsRefRow.Type;

const remoteBranchName = (ref: VcsRefRow) =>
  ref.remoteName !== null && ref.name.startsWith(`${ref.remoteName}/`)
    ? ref.name.slice(ref.remoteName.length + 1)
    : ref.name;

/** apps/web's filterBaseRefChoices: the choices whose label or either ref holds `query`. */
export function filterBaseRefChoices(
  choices: ReadonlyArray<BaseRefChoice>,
  query: string,
): ReadonlyArray<BaseRefChoice> {
  // As the branch picker reads it: "fix login" finds fix-login.
  const trimmed = sanitizeNewRefName(query);
  if (trimmed.length === 0) return choices;
  return choices.filter((choice) =>
    [choice.label, choice.local ?? "", choice.remote ?? ""].some((name) =>
      refSearchMatches(name, trimmed),
    ),
  );
}

/** apps/web lib/baseRefChoices `buildBaseRefChoices`: origin's copy pairs first. */
export function buildBaseRefChoices(
  locals: ReadonlyArray<VcsRefRow>,
  remotes: ReadonlyArray<VcsRefRow>,
): ReadonlyArray<BaseRefChoice> {
  const remotesByBranchName = new Map<string, Array<VcsRefRow>>();
  for (const remote of remotes) {
    const branchName = remoteBranchName(remote);
    const named = remotesByBranchName.get(branchName);
    if (named) named.push(remote);
    else remotesByBranchName.set(branchName, [remote]);
  }
  const pairedRemotes = new Set<VcsRefRow>();
  const paired = locals.map((local) => {
    const matches = (remotesByBranchName.get(local.name) ?? []).filter(
      (remote) => !pairedRemotes.has(remote),
    );
    const remote = matches.find((candidate) => candidate.remoteName === "origin") ?? matches[0];
    if (remote !== undefined) pairedRemotes.add(remote);
    return {
      id: `local:${local.name}`,
      label: local.name,
      local: local.name,
      remote: remote?.name ?? null,
    };
  });
  const remoteOnly = remotes
    .filter((remote) => !pairedRemotes.has(remote))
    .map((remote) => ({
      id: `remote:${remote.name}`,
      label: remote.name,
      local: null,
      remote: remote.name,
    }));
  return [...paired, ...remoteOnly];
}

/** apps/web's base-ref search: the server matches `query` among one kind of ref, 100 at most. */
export class VcsRefsQuery extends Query.Service<VcsRefsQuery>()("t3/panel/VcsRefs", {
  args: {
    environmentId: EnvironmentId,
    cwd: Schema.String,
    refKind: Schema.Literals(["local", "remote"]),
    query: Schema.String,
  },
  success: Schema.Array(VcsRefRow),
  error: Schema.String,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<T3Rpc.T3Rpc>();
      return ({ environmentId, cwd, refKind, query }) =>
        route
          .effect(
            environmentId,
            Effect.flatMap(T3Rpc.T3Rpc, (rpc) => rpc.client).pipe(
              Effect.flatMap((client) =>
                client[WS_METHODS.vcsListRefs]({
                  cwd,
                  includeMatchingRemoteRefs: true,
                  refKind,
                  ...(query.length > 0 ? { query } : {}),
                  limit: 100,
                }),
              ),
            ),
          )
          .pipe(
            Effect.map(({ refs }) =>
              refs.map((ref) => ({ name: ref.name, remoteName: ref.remoteName ?? null })),
            ),
            Effect.mapError(failureReason),
          );
    }),
  );
}

/**
 * A changed image's working-tree copy, as apps/web previews a binary image change. `revision`
 * follows the diff read, so a refreshed diff reads the image again.
 */
export class DiffImageUrlQuery extends Query.Service<DiffImageUrlQuery>()("t3/panel/DiffImageUrl", {
  args: {
    environmentId: EnvironmentId,
    threadId: Schema.NullOr(ThreadId),
    cwd: Schema.String,
    relativePath: Schema.String,
    revision: Schema.String,
  },
  success: Schema.String,
  error: FilesApi.FilesRequestError,
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const inEnvironment = yield* filesIn;
      return ({ environmentId, revision: _revision, ...input }) =>
        inEnvironment(environmentId, (files) => files.createFileUrl(input));
    }),
  );
}

export const layer = GitDiffStream.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      GitDiffQuery.layer,
      GitDiffCompletion.layer,
      TurnDiffQuery.layer,
      ThreadDiffContextQuery.layer,
      ReachableRepositoriesQuery.layer,
      FilePatchQuery.layer,
      BranchCommitsQuery.layer,
      VcsRefsQuery.layer,
      DiffImageUrlQuery.layer,
    ),
  ),
);

export type DiffQueries =
  | GitDiffQuery
  | GitDiffCompletion
  | GitDiffStream
  | TurnDiffQuery
  | ThreadDiffContextQuery
  | ReachableRepositoriesQuery
  | FilePatchQuery
  | BranchCommitsQuery
  | VcsRefsQuery
  | DiffImageUrlQuery;
