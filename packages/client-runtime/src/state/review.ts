import {
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  VcsUnsupportedOperationError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { request } from "../rpc/client.ts";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
  type QueryAnswerHandler,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

interface PreviewRevisionState {
  readonly key: string | null;
  /** When the preview's pending read was first seen; set only while it waits. */
  readonly requestedAt: number | undefined;
  /** True only while the initial preview load has stayed waiting without a key or failure. */
  readonly initialLoad: boolean;
  /** Monotonic revision patches are read under. */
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

function filePreviewContentKey(
  preview: ReviewDiffPreviewResult,
  file: NonNullable<ReviewDiffPreviewInput["file"]>,
): string | null {
  const source = preview.sources.find((candidate) => candidate.kind === file.sourceKind);
  if (source === undefined) return null;
  const stat = source.files?.find(
    (candidate) => candidate.path === file.path && candidate.previousPath === file.previousPath,
  );
  if (stat !== undefined && stat.fingerprint !== undefined) {
    return JSON.stringify([
      source.baseRef,
      source.headRef,
      source.mergeBase ?? null,
      stat.path,
      stat.previousPath,
      stat.changeType ?? null,
      stat.additions,
      stat.deletions,
      stat.fingerprint,
    ]);
  }
  if (stat === undefined && preview.incomplete === true) return null;
  // Without a per-file fingerprint, deferred or truncated previews do not hash file contents;
  // fall back to generatedAt so same-line-count edits on older servers or submodules still refresh.
  const fallbackStamp =
    source.patchesDeferred === true || source.truncated === true
      ? DateTime.formatIso(preview.generatedAt)
      : null;
  if (stat !== undefined) {
    return JSON.stringify([
      source.baseRef,
      source.headRef,
      source.mergeBase ?? null,
      source.diffHash,
      fallbackStamp,
      stat.path,
      stat.previousPath,
      stat.changeType ?? null,
      stat.additions,
      stat.deletions,
    ]);
  }
  return JSON.stringify([
    source.baseRef,
    source.headRef,
    source.mergeBase ?? null,
    source.diffHash,
    fallbackStamp,
  ]);
}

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
  const patchReadStartedAt = new WeakMap<ReviewDiffPreviewSource, number>();
  // Kept alive so a swept node does not reset the count and fake a Refresh.
  const userRefreshes = Atom.family((_previewKey: string) => Atom.make(0).pipe(Atom.keepAlive));
  const previewKey = (target: { readonly environmentId: string; readonly input: unknown }) =>
    JSON.stringify([target.environmentId, target.input]);
  const diffFileScheduler = createAtomCommandScheduler();
  const diffPreview = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:review:diff-preview",
    tag: WS_METHODS.reviewGetDiffPreview,
    staleTimeMs: 5_000,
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
  // A file patch is a slice of the comparison its preview generated, so a preview revision
  // whose file key changed makes it stale. Unchanged keys keep loaded patches until a Refresh.
  const previewRevision = (
    target: Parameters<typeof diffPreview>[0],
    file: NonNullable<ReviewDiffPreviewInput["file"]>,
    patch: Atom.Atom<AsyncResult.AsyncResult<ReviewDiffPreviewSource, unknown>>,
  ) => {
    // Held outside the node so a swept and rebuilt node does not report a revision change.
    const states = new WeakMap<AtomRegistry.AtomRegistry, PreviewRevisionState>();
    return Atom.make((get) => {
      // Reading the preview here keeps its query mounted while any of its patches is read.
      const result = get(diffPreview(target));
      // A failed refresh keeps the last revision, so an error does not refresh every patch.
      const key = Option.match(AsyncResult.value(result), {
        onNone: () => null,
        onSome: (preview) => filePreviewContentKey(preview, file),
      });
      const previous = states.get(get.registry);
      const refreshes = get(userRefreshes(previewKey(target)));
      const userRefreshed = previous !== undefined && refreshes !== previous.userRefreshes;
      // A user Refresh counts as a key change once its preview settles: edits that cancel out
      // (A → B → A) leave the key unchanged while a patch read at B stays cached.
      const userRefreshPending =
        previous !== undefined && (previous.userRefreshPending || userRefreshed);
      const userRefreshSettled = userRefreshPending && !result.waiting && key !== null;
      // A Refresh restarts the clock, so a patch read during an older pending preview is stale.
      const priorRequestedAt = userRefreshed ? undefined : previous?.requestedAt;
      const requestedAt = result.waiting
        ? // @effect-diagnostics-next-line globalDate:off - Compared with `AsyncResult` timestamps, which come from `Date.now`.
          (priorRequestedAt ?? Date.now())
        : undefined;
      const initialLoad =
        (previous?.initialLoad ?? true) &&
        key === null &&
        result.waiting &&
        (result._tag === "Initial" ||
          (result._tag === "Success" && result.value.incomplete === true));
      let revision = previous?.revision ?? 0;
      if (previous !== undefined && key !== null && (key !== previous.key || userRefreshSettled)) {
        // A Refresh seen after its preview already settled re-reads patches read before it.
        const since =
          requestedAt ??
          priorRequestedAt ??
          // @effect-diagnostics-next-line globalDate:off - Compared with patch read starts, which come from `Date.now`.
          (userRefreshSettled ? Date.now() : undefined);
        const read = get.once(patch);
        // A changed key re-reads every loaded patch: one that overlapped the preview's read may
        // predate an edit the preview saw. On the first key or a Refresh with an unchanged key, a
        // settled read started at/after `since` is fresh, and cold load keeps its waiting reads.
        const startedAt =
          !read.waiting && read._tag === "Success"
            ? (patchReadStartedAt.get(read.value) ?? read.timestamp)
            : undefined;
        const fresh =
          (previous.key === null || key === previous.key) &&
          since !== undefined &&
          startedAt !== undefined &&
          startedAt >= since;
        const initialColdRead =
          previous.key === null && previous.initialLoad && read._tag === "Initial" && read.waiting;
        if (!fresh && !initialColdRead) revision = previous.revision + 1;
      }
      states.set(get.registry, {
        key: key ?? previous?.key ?? null,
        requestedAt,
        initialLoad,
        revision,
        userRefreshes: refreshes,
        userRefreshPending: userRefreshPending && !userRefreshSettled,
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
    /** Call after a user Refreshes a preview, so its loaded patches re-read even if unchanged. */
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
      execute: (input: {
        request: ReviewDiffPreviewInput & { file: NonNullable<ReviewDiffPreviewInput["file"]> };
        cacheKey: string;
        /** The preview this patch belongs to; its revisions refresh the patch. */
        preview?: ReviewDiffPreviewInput;
      }) =>
        patchReads
          .withPermit(
            Effect.suspend(() => {
              // @effect-diagnostics-next-line globalDateInEffect:off - Compared with `requestedAt` (`Date.now`) in `previewRevision`.
              const startedAt = Date.now();
              return request(WS_METHODS.reviewGetDiffPreview, input.request).pipe(
                Effect.map((result) => ({ result, startedAt })),
              );
            }),
          )
          .pipe(
            Effect.flatMap(({ result, startedAt }) => {
              const source = result.sources.find(
                (source) => source.kind === input.request.file.sourceKind,
              );
              if (!source) {
                return Effect.fail(
                  new VcsUnsupportedOperationError({
                    operation: "review.diffFilePatch",
                    kind: "git",
                    detail: "Diff no longer available. Refresh the comparison.",
                  }),
                );
              }
              patchReadStartedAt.set(source, startedAt);
              return Effect.succeed(source);
            }),
          ),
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
