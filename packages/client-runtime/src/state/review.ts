import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  REVIEW_FILE_GROUP_LIMIT,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { VcsUnsupportedOperationError } from "@t3tools/contracts/vcs";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Semaphore from "effect/Semaphore";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { currentSession, request, requestInSession } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { projectFileWriteRevision } from "./projectCommands.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
  type QueryAnswerHandler,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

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
  // The Changes row and Diff share a query. Once Diff has used it, even a refresh with
  // only the row visible needs fingerprints to check cached patches on reopen.
  const patchPreviews = new WeakSet<Atom.Atom<unknown>>();
  const summaryReads = new WeakMap<ReviewDiffPreviewResult, Latch.Latch>();
  let summaryRevision = 0;
  const diffSummary = createEnvironmentRpcQueryAtomFamily(runtime, {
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
      const prior = Option.getOrUndefined(previous);
      // Diff can open between the tracked read and its completion, so both need fingerprints.
      if (
        (!prior || prior.incomplete) &&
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
      } else if (input.metadataOnly && input.sourceKind === "branch-range" && prior) {
        const { environmentId } = (yield* EnvironmentSupervisor.EnvironmentSupervisor).target;
        if (!patchPreviews.has(diffSummary({ environmentId, input }))) {
          const done = yield* Latch.make();
          summaryReads.set(prior, done);
          const summary = yield* request(WS_METHODS.reviewGetDiffPreview, input).pipe(
            Effect.ensuring(done.open),
          );
          // Without fingerprints equal stats can hide changed contents. Keep expanded file
          // contents on first open separate from those of any earlier preview.
          return {
            ...summary,
            sources: summary.sources.map((source) => ({
              ...source,
              diffHash: `summary:${++summaryRevision}:${source.diffHash}`,
            })),
          };
        }
      }
      return yield* request(WS_METHODS.reviewGetDiffPreview, requestInput);
    }),
    ...(options.onDiffPreviewAnswer === undefined ? {} : { onAnswer: options.onDiffPreviewAnswer }),
  });
  const diffPreview = (target: Parameters<typeof diffSummary>[0]) => {
    const query = diffSummary(target);
    patchPreviews.add(query);
    return query;
  };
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
    const latest = listed && Option.getOrUndefined(AsyncResult.value(listed));
    // A patch read during a summary refresh would have no fingerprint to prove it fresh
    // when the summary lands. Wait for that one request, including on failure or cancellation.
    const summary = listed?.waiting && latest && summaryReads.get(latest);
    if (summary) yield* summary.await;
    const stat = fileStat(
      latest?.sources.find((source) => source.kind === file.sourceKind),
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
    diffSummary,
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
