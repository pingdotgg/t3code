import {
  REVIEW_FILE_GROUP_LIMIT,
  type ComposerContextRecord,
  type EnvironmentId,
  type ProjectId,
  type ReviewCommentContextRecord,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  type ScopedThreadRef,
  type WorkspaceListFoldersResult,
  type WorkspaceTaskFolderResult,
  VcsUnsupportedOperationError,
  WS_METHODS,
} from "@t3tools/contracts";
import { findDiffExcerptInRows } from "@t3tools/shared/diffExcerpt";
import { relocateReviewComment } from "@t3tools/shared/reviewCommentFormat";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Semaphore from "effect/Semaphore";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { currentSession, request, requestInSession } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { projectFileWriteRevision } from "./projectCommands.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
  type QueryAnswerHandler,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { scopedThreadKey } from "../environment/scoped.ts";
import type { createFilesystemEnvironmentAtoms } from "./filesystem.ts";
import type { createVcsEnvironmentAtoms } from "./vcs.ts";
import {
  resolveThreadGitRepository,
  threadChangedRepositories,
  type ThreadGitRepository,
} from "./threadRepositories.ts";

const repositoryPathByThread = Atom.family((_key: string) =>
  Atom.make<string | null>(null).pipe(Atom.keepAlive),
);

export function reviewRepositoryPathAtom(ref: ScopedThreadRef) {
  return repositoryPathByThread(scopedThreadKey(ref));
}

interface ReviewCheckout extends ScopedThreadRef {
  readonly projectId: ProjectId | null;
  readonly cwd: string | null;
  readonly worktreePath: string | null;
  readonly tracksFolders: boolean;
}

type ReviewListing = WorkspaceTaskFolderResult | WorkspaceListFoldersResult;

interface CheckoutFailure {
  readonly cause: Cause.Cause<unknown>;
  readonly query: Atom.Atom<unknown>;
  readonly waiting: boolean;
}

interface ReviewCheckoutData {
  readonly changed: ReadonlyArray<ThreadGitRepository>;
  readonly listing: ReviewListing | null;
  readonly isRepo: boolean | null;
  readonly listingPending: boolean;
  readonly listingFailure?: CheckoutFailure | null;
  readonly statusFailure?: CheckoutFailure | null;
}

export function createReviewCheckoutAtom(
  filesystem: Pick<
    ReturnType<typeof createFilesystemEnvironmentAtoms>,
    "taskFolder" | "listFolders"
  >,
  vcs: Pick<ReturnType<typeof createVcsEnvironmentAtoms>, "status">,
  threadAtom: (ref: ScopedThreadRef) => Atom.Atom<{
    readonly projection: Parameters<typeof threadChangedRepositories>[0];
  } | null>,
) {
  // Only the answers outlive the screen. An offline remount must not subscribe to the host.
  const last = Atom.family((_key: string) =>
    Atom.make<ReviewCheckoutData>({
      changed: [],
      listing: null,
      isRepo: null,
      listingPending: true,
    }).pipe(Atom.keepAlive),
  );
  const live = Atom.family((key: string) => {
    const { environmentId, threadId, cwd, projectId, worktreePath, tracksFolders } = JSON.parse(
      key,
    ) as ReviewCheckout;
    const kept = last(key);
    // Thread snapshots can expire before their cached diffs. Keep only the ordered repository paths.
    const changes = Atom.map(threadAtom({ environmentId, threadId }), (thread) =>
      thread ? threadChangedRepositories(thread.projection) : null,
    );
    const statusQuery = cwd === null ? null : vcs.status({ environmentId, input: { cwd } });
    const listingQuery: Atom.Atom<AsyncResult.AsyncResult<ReviewListing, unknown>> | null =
      !tracksFolders || projectId === null
        ? null
        : worktreePath === null
          ? filesystem.listFolders({ environmentId, input: { projectId } })
          : filesystem.taskFolder({ environmentId, input: { worktreePath } });
    return Atom.make((get) => {
      const previous = get.once(kept);
      const changed = get(changes) ?? previous.changed;
      const status = statusQuery && get(statusQuery);
      const folders = listingQuery && get(listingQuery);
      const listing =
        folders === null ? null : AsyncResult.getOrElse(folders, () => previous.listing);
      const isRepo =
        status === null
          ? null
          : (AsyncResult.getOrElse(status, () => null)?.isRepo ?? previous.isRepo);
      if (
        changed !== previous.changed ||
        listing !== previous.listing ||
        isRepo !== previous.isRepo
      ) {
        get.set(kept, {
          changed,
          listing,
          isRepo,
          listingPending: tracksFolders && listing === null,
        });
      }
      return {
        changed,
        listing,
        isRepo,
        listingPending: folders?.waiting === true,
        listingFailure:
          listing === null && listingQuery && folders?._tag === "Failure"
            ? { cause: folders.cause, query: listingQuery, waiting: folders.waiting }
            : null,
        statusFailure:
          isRepo === null && statusQuery && status?._tag === "Failure"
            ? { cause: status.cause, query: statusQuery, waiting: status.waiting }
            : null,
      };
    });
  });
  return (scope: ReviewCheckout, enabled: boolean): Atom.Atom<ReviewCheckoutData> => {
    const key = JSON.stringify(scope);
    return enabled ? live(key) : last(key);
  };
}

export function reviewGitRepository(input: {
  readonly checkout: ReviewCheckoutData | null;
  readonly projection?: Parameters<typeof threadChangedRepositories>[0] | undefined;
  readonly threadCwd: string | null;
  readonly threadName: string;
  readonly savedPath: string | null;
}) {
  const { checkout, savedPath } = input;
  if (!checkout) {
    return {
      options: [],
      selected: null,
      resolving: false,
      failure: null,
      listingFailure: null,
      cwd: null,
    };
  }
  const { listing, listingPending } = checkout;
  const threadIsRepo = checkout.isRepo ?? true;
  const { repositories, repository, resolving, cwd } = resolveThreadGitRepository({
    changed: input.projection ? threadChangedRepositories(input.projection) : checkout.changed,
    threadCwd: input.threadCwd,
    savedPath,
    threadIsRepo,
    taskFolder: listing && "taskFolder" in listing ? listing.taskFolder : null,
    folders: listing && "folders" in listing ? listing.folders : null,
    listingPending,
  });
  const listingFailure = checkout.listingFailure ?? null;
  const statusFailure = repository === null ? checkout.statusFailure : null;
  // The root diff is usable without the picker, but falling back to it requires a working status.
  const failure = statusFailure ?? (savedPath !== null || !threadIsRepo ? listingFailure : null);
  const root =
    threadIsRepo &&
    input.threadCwd &&
    (repositories.length > 0 || resolving || failure || listingFailure)
      ? { repositoryPath: null, name: input.threadName, cwd: input.threadCwd }
      : null;
  return {
    options: root ? [root, ...repositories] : repositories,
    selected: resolving || failure ? null : (repository ?? root),
    resolving: resolving || failure?.waiting === true,
    failure: failure?.waiting ? null : failure,
    listingFailure: listingFailure?.waiting ? null : listingFailure,
    cwd: failure ? null : cwd,
  };
}

export function retryReviewCheckout(
  registry: AtomRegistry.AtomRegistry,
  { failure, listingFailure }: ReturnType<typeof reviewGitRepository>,
) {
  if (listingFailure) registry.refresh(listingFailure.query);
  if (failure && failure !== listingFailure) registry.refresh(failure.query);
}

export type ReviewGitSectionState = "loading" | "failed" | "unavailable" | null;

/** Without a Git section, Review falls back to a turn and hides the repository picker. */
export function reviewGitSectionState(
  repository: ReturnType<typeof reviewGitRepository>,
  access: { readonly canReadFiles: boolean; readonly isPending: boolean },
  preview: { readonly isPending: boolean; readonly failed: boolean; readonly empty: boolean },
): ReviewGitSectionState {
  if (access.isPending) return "loading";
  if (!access.canReadFiles) return null;
  if (repository.resolving || preview.isPending) return "loading";
  if (repository.failure || preview.failed) return "failed";
  return preview.empty && repository.options.length > 0 ? "unavailable" : null;
}

function checkoutSectionId(id: string, cwd: string) {
  return `${id}:${Hash.string(cwd)}`;
}

/** Menu ids stay stable across repositories, but comments and file state belong to one checkout. */
export function reviewSectionForRepository<
  T extends { readonly id: string; readonly kind: string; readonly title: string },
>(section: T, { cwd, selected }: ReturnType<typeof reviewGitRepository>) {
  return section.kind === "turn" || cwd === null
    ? section
    : {
        ...section,
        id: checkoutSectionId(section.id, cwd),
        title: selected?.repositoryPath ? `${section.title} · ${selected.name}` : section.title,
      };
}

export function reviewCommentUpdates(
  sectionId: string,
  records: ReadonlyArray<ComposerContextRecord>,
  files: ReadonlyArray<{
    readonly path: string;
    readonly rows: Parameters<typeof relocateReviewComment>[1];
  }>,
  // Legacy comments lack a checkout identity. Only apply these matches on explicit request.
  recovery?: { readonly rootCwd: string },
) {
  const matches = new Map<string, ReviewCommentContextRecord>();
  for (const record of records) {
    if (record.kind !== "review-comment" || "payload" in record || record.pullRequest !== undefined)
      continue;
    if (recovery) {
      if (
        (record.sectionId !== "git:working-tree" && record.sectionId !== "git:branch-range") ||
        checkoutSectionId(record.sectionId, recovery.rootCwd) !== sectionId
      )
        continue;
    } else if (record.sectionId !== sectionId) continue;
    const file = files.find((candidate) => candidate.path === record.filePath);
    if (!file) continue;
    const moved = relocateReviewComment(record, file.rows);
    if (recovery) {
      if (moved || findDiffExcerptInRows(file.rows, record.diff, record.startIndex).found) {
        matches.set(record.contextId, { ...(moved ?? record), sectionId });
      }
    } else if (moved) {
      matches.set(record.contextId, moved);
    }
  }
  return matches.size > 0 ? matches : null;
}

type ReviewFile = NonNullable<ReviewDiffPreviewInput["file"]>;

// A group arrives in one message, so its first file waits for all of it. This many changed lines
// keep that wait short on a slow link.
const REVIEW_FILE_GROUP_MAX_LINES = 3_000;

const answersFileGroups = (session: RpcSession) =>
  session.initialConfig.pipe(
    Effect.map((config) => config.environment.capabilities.reviewFileGroups === true),
    Effect.orElseSucceed(() => false),
  );

/** How many of these files, from the first on, one read takes. A long file gets its own. */
export function reviewFileGroupSize(
  files: ReadonlyArray<Pick<ReviewDiffFileStat, "additions" | "deletions">>,
) {
  let lines = 0;
  const end = files.findIndex((file, index) => {
    lines += file.additions + file.deletions;
    return index === REVIEW_FILE_GROUP_LIMIT || (index > 0 && lines > REVIEW_FILE_GROUP_MAX_LINES);
  });
  return end < 0 ? files.length : end;
}

class FilePatchRequest extends Request.Class<
  {
    readonly comparison: Omit<ReviewDiffPreviewInput, "file" | "files">;
    readonly file: ReviewFile;
    /** The changed lines that its preview counts. */
    readonly stat: Parameters<typeof reviewFileGroupSize>[0][number];
    readonly session: RpcSession;
    readonly supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  },
  ReviewDiffPreviewSource,
  | VcsUnsupportedOperationError
  | Effect.Error<ReturnType<typeof requestInSession<typeof WS_METHODS.reviewGetDiffPreview>>>
> {}

interface ReviewFilePatchInput {
  readonly request: ReviewDiffPreviewInput & { readonly file: ReviewFile };
  readonly cacheKey: string;
  /** The preview this patch belongs to; its revisions refresh the patch. */
  readonly preview?: ReviewDiffPreviewInput;
}

/**
 * One patch query per row of an ordered file list, built on first use. A `diffFilePatch` lookup
 * serializes its whole target, so a client keeps the returned function for as long as the list
 * and the request hold instead of asking again for rows it already has.
 */
export function reviewFilePatchQueries<Query>(
  diffFilePatch: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: ReviewFilePatchInput;
  }) => Query,
  target: {
    readonly environmentId: EnvironmentId;
    readonly files: ReadonlyArray<Pick<ReviewDiffFileStat, "path" | "previousPath" | "changeType">>;
    readonly sourceKind: ReviewFile["sourceKind"];
    readonly input: Omit<ReviewFilePatchInput, "request"> & {
      readonly request: Omit<ReviewDiffPreviewInput, "file">;
    };
  },
): (index: number) => Query | null {
  const queries: Array<Query | undefined> = [];
  return (index) => {
    const file = target.files[index];
    if (!file) return null;
    return (queries[index] ??= diffFilePatch({
      environmentId: target.environmentId,
      input: {
        ...target.input,
        request: {
          ...target.input.request,
          file: {
            path: file.path,
            previousPath: file.previousPath,
            ...(file.changeType ? { changeType: file.changeType } : {}),
            sourceKind: target.sourceKind,
          },
        },
      },
    }));
  };
}

interface PatchCheckState {
  /** The newest preview this patch is known to match, or to have been read after. */
  readonly checked: ReviewDiffPreviewResult | undefined;
  /** Bumped to re-read the patch. */
  readonly revision: number;
  /** The user Refresh count last seen, and whether one still waits for its preview to settle. */
  readonly userRefreshes: number;
  readonly userRefreshPending: boolean;
}

function mergeReviewDiffPreviewCompletion(
  tracked: ReviewDiffPreviewResult,
  completion: ReviewDiffPreviewResult,
): ReviewDiffPreviewResult {
  if (completion.completionMode === "unchanged") {
    const { incomplete: _incomplete, completionToken: _token, ...base } = tracked;
    return {
      ...base,
      generatedAt: completion.generatedAt,
    };
  }
  if (completion.completionMode === "append-files") {
    const deltaByKind = new Map(completion.sources.map((source) => [source.kind, source]));
    const { incomplete: _incomplete, completionToken: _token, ...base } = tracked;
    return {
      ...base,
      generatedAt: completion.generatedAt,
      sources: tracked.sources.map((source) => {
        const delta = deltaByKind.get(source.kind);
        if (delta === undefined) return source;
        const mergedFiles =
          source.files === undefined && delta.files === undefined
            ? undefined
            : [...(source.files ?? []), ...(delta.files ?? [])].sort((left, right) =>
                left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
              );
        return {
          ...delta,
          ...(mergedFiles === undefined ? {} : { files: mergedFiles }),
        };
      }),
    };
  }
  return completion;
}

// Built once per preview's file list; a refresh replaces the list, so the index follows it.
const fileStatIndexes = new WeakMap<
  NonNullable<ReviewDiffPreviewSource["files"]>,
  Map<string, ReviewDiffFileStat>
>();

const fileKey = (path: string, previousPath: string | null) =>
  previousPath === null ? path : `${path}\0${previousPath}`;

/** What a preview source or a patch read says about a file. */
const fileStat = (source: ReviewDiffPreviewSource | undefined, file: ReviewFile) => {
  const files = source?.files;
  if (files === undefined) return undefined;
  let index = fileStatIndexes.get(files);
  if (index === undefined) {
    index = new Map();
    for (const stat of files) {
      const key = fileKey(stat.path, stat.previousPath);
      if (!index.has(key)) index.set(key, stat);
    }
    fileStatIndexes.set(files, index);
  }
  return index.get(fileKey(file.path, file.previousPath));
};

export function createReviewEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    readonly onDiffPreviewAnswer?: QueryAnswerHandler<
      ReviewDiffPreviewInput,
      ReviewDiffPreviewResult
    >;
  } = {},
) {
  const patchReads = Semaphore.makeUnsafe(4);
  const readPatches = (
    { comparison, session, supervisor }: FilePatchRequest,
    files: Pick<ReviewDiffPreviewInput, "file" | "files">,
  ) =>
    requestInSession(session, WS_METHODS.reviewGetDiffPreview, {
      ...comparison,
      ...files,
      includeFileFingerprints: true,
    }).pipe(
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      patchReads.withPermit,
      Effect.map((result) => result.sources),
    );
  const readPatch = Effect.fnUntraced(function* (read: FilePatchRequest) {
    const sources = yield* readPatches(read, { file: read.file });
    return (
      sources.find((source) => source.kind === read.file.sourceKind) ??
      (yield* new VcsUnsupportedOperationError({
        operation: "review.diffFilePatch",
        kind: "git",
        detail: "Diff no longer available. Refresh the comparison.",
      }))
    );
  });
  // The server reads a group with about the Git processes of one file, so files asked for together
  // share a read. What an answer leaves out goes into the next one, or alone once a read gives none.
  const patchResolver = RequestResolver.makeWith<FilePatchRequest>({
    batchKey: ({ request }) => request.session,
    delay: Effect.yieldNow,
    collectWhile: () => true,
    runAll: Effect.fnUntraced(function* (entries) {
      const readsGroups =
        entries.length > 1 && (yield* answersFileGroups(entries[0].request.session));
      // A rename can take Git three times as long, so the other files do not wait for one.
      const comparisons = Arr.groupBy(entries, ({ request: { comparison, file } }) =>
        JSON.stringify([comparison, file.sourceKind, file.previousPath !== null]),
      );
      yield* Effect.forEach(
        Object.values(comparisons).flatMap((same) =>
          Arr.chop(same, (rest) =>
            Arr.splitAtNonEmpty(
              rest,
              readsGroups ? reviewFileGroupSize(rest.map(({ request }) => request.stat)) : 1,
            ),
          ),
        ),
        Effect.fnUntraced(function* (group) {
          let rest: ReadonlyArray<(typeof group)[number]> = group;
          while (rest.length > 1) {
            const sources = yield* readPatches(group[0].request, {
              files: rest.map(({ request }) => request.file),
            }).pipe(Effect.orElseSucceed(() => []));
            const left: Array<(typeof group)[number]> = [];
            for (const entry of rest) {
              const source = sources.find((source) => fileStat(source, entry.request.file));
              if (source) entry.completeUnsafe(Exit.succeed(source));
              else left.push(entry);
            }
            if (left.length === rest.length) break;
            rest = left;
          }
          yield* Effect.forEach(
            rest,
            (entry) =>
              Effect.exit(readPatch(entry.request)).pipe(
                Effect.map((patch) => entry.completeUnsafe(patch)),
              ),
            { concurrency: "unbounded", discard: true },
          );
        }),
        { concurrency: "unbounded", discard: true },
      );
    }),
  });
  // Kept alive so a swept node does not reset the count and fake a Refresh.
  const userRefreshes = Atom.family((_previewKey: string) => Atom.make(0).pipe(Atom.keepAlive));
  const previewKey = (target: { readonly environmentId: string; readonly input: unknown }) =>
    JSON.stringify([target.environmentId, target.input]);
  const diffFileScheduler = createAtomCommandScheduler();
  const diffPreview = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:review:diff-preview",
    tag: WS_METHODS.reviewGetDiffPreview,
    staleTimeMs: 5_000,
    refreshTrigger: ({ environmentId, input }) =>
      input.commitSha === undefined
        ? projectFileWriteRevision(environmentId, input.cwd)
        : undefined,
    execute: Effect.fn("review.diffPreview")(function* (
      input: ReviewDiffPreviewInput,
      emit: (value: ReviewDiffPreviewResult) => Effect.Effect<void>,
      previous: Option.Option<ReviewDiffPreviewResult>,
    ) {
      const requestInput =
        input.file === undefined ? { ...input, includeFileFingerprints: true } : input;
      const hasCompletePreview = Option.exists(previous, (preview) => !preview.incomplete);
      if (
        !hasCompletePreview &&
        input.sourceKind &&
        !input.file &&
        !input.commitSha &&
        !input.trackedOnly
      ) {
        const tracked = yield* request(WS_METHODS.reviewGetDiffPreview, {
          ...requestInput,
          trackedOnly: true,
        });
        // Older servers ignore trackedOnly and already return the complete preview.
        if (!tracked.incomplete) return tracked;
        yield* emit(tracked);
        if (tracked.completionToken !== undefined) {
          const completion = yield* request(WS_METHODS.reviewGetDiffPreview, {
            ...requestInput,
            completionToken: tracked.completionToken,
            completionDelta: true,
          });
          return mergeReviewDiffPreviewCompletion(tracked, completion);
        }
      }
      return yield* request(WS_METHODS.reviewGetDiffPreview, requestInput);
    }),
    ...(options.onDiffPreviewAnswer === undefined ? {} : { onAnswer: options.onDiffPreviewAnswer }),
  });
  const requestPatch = Effect.fnUntraced(function* (
    { file, ...comparison }: ReviewDiffPreviewInput & { file: ReviewFile },
    preview: ReviewDiffPreviewInput | undefined,
  ) {
    const registry = yield* AtomRegistry.AtomRegistry;
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const session = yield* currentSession();
    const { environmentId } = supervisor.target;
    // `previewRevision` keeps this query mounted while the patch is read.
    const listed = preview && registry.get(diffPreview({ environmentId, input: preview }));
    const stat = fileStat(
      listed &&
        Option.getOrUndefined(AsyncResult.value(listed))?.sources.find(
          (source) => source.kind === file.sourceKind,
        ),
      file,
    ) ?? { additions: 0, deletions: 0 };
    return yield* Effect.request(
      new FilePatchRequest({ comparison, file, stat, session, supervisor }),
      patchResolver,
    );
  });
  // A file patch is a slice of the comparison its preview generated. Each newly settled preview
  // re-reads a loaded patch unless the server fingerprinted both from the same file content.
  const previewRevision = (
    target: Parameters<typeof diffPreview>[0],
    file: ReviewFile,
    patch: Atom.Atom<AsyncResult.AsyncResult<ReviewDiffPreviewSource, unknown>>,
  ) => {
    // Held outside the node so a swept and rebuilt node does not report a revision change.
    const states = new WeakMap<AtomRegistry.AtomRegistry, PatchCheckState>();
    return Atom.make((get) => {
      // Reading the preview here keeps its query mounted while any of its patches is read.
      const result = get(diffPreview(target));
      const refreshes = get(userRefreshes(previewKey(target)));
      const latest = Option.getOrUndefined(AsyncResult.value(result));
      const previous = states.get(get.registry);
      if (previous === undefined) {
        // Built just before the patch's first read starts, so that read is newer than `latest`.
        states.set(get.registry, {
          checked: latest,
          revision: 0,
          userRefreshes: refreshes,
          userRefreshPending: false,
        });
        return 0;
      }
      let { checked, revision } = previous;
      // A user Refresh re-reads every loaded patch once its preview settles.
      let userRefreshPending = previous.userRefreshPending || refreshes !== previous.userRefreshes;
      // A failed refresh keeps its last value, which was already checked.
      const settled = result.waiting ? undefined : latest;
      if (settled !== undefined && settled !== checked) {
        const expected = fileStat(
          settled.sources.find((source) => source.kind === file.sourceKind),
          file,
        )?.fingerprint;
        // Subscribed only while a check is due, so a pending read is checked once it settles.
        const read = get(patch);
        const readSettled = !read.waiting && read._tag !== "Initial";
        // Wait for a pending read only when its fingerprint can still prove it fresh.
        if (userRefreshPending || expected === undefined || readSettled) {
          const fresh =
            !userRefreshPending &&
            expected !== undefined &&
            readSettled &&
            read._tag === "Success" &&
            fileStat(read.value, file)?.fingerprint === expected;
          if (!fresh) revision += 1;
          checked = settled;
          userRefreshPending = false;
        }
      }
      states.set(get.registry, {
        checked,
        revision,
        userRefreshes: refreshes,
        userRefreshPending,
      });
      return revision;
    });
  };
  return {
    branchCommits: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:review:branch-commits",
      tag: WS_METHODS.reviewGetBranchCommits,
      staleTimeMs: 5_000,
    }),
    diffPreview,
    /**
     * Call before refreshing a preview for a user Refresh: once it settles, its loaded patches
     * re-read even if unchanged.
     */
    markDiffPreviewUserRefresh: (
      registry: AtomRegistry.AtomRegistry,
      target: Parameters<typeof diffPreview>[0],
    ) => registry.update(userRefreshes(previewKey(target)), (count) => count + 1),
    diffFilePatch: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:review:diff-file-patch",
      staleTimeMs: 5 * 60_000,
      refreshTrigger: ({ environmentId, input }, patch) =>
        input.preview === undefined
          ? undefined
          : previewRevision({ environmentId, input: input.preview }, input.request.file, patch),
      execute: (input: ReviewFilePatchInput) => requestPatch(input.request, input.preview),
    }),
    diffFileContents: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:review:diff-file-contents",
      tag: WS_METHODS.reviewGetDiffFileContents,
      scheduler: diffFileScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([
            environmentId,
            input.cwd,
            input.sourceKind,
            input.baseRef,
            input.headRef,
            input.oldPath,
            input.newPath,
            input.changeType,
          ]),
      },
    }),
  };
}
