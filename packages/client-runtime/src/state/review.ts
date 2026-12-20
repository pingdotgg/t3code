import {
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  type ScopedThreadRef,
  VcsUnsupportedOperationError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { request } from "../rpc/client.ts";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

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
import { resolveThreadGitRepository } from "./threadRepositories.ts";

const repositoryPathByThread = Atom.family((_key: string) =>
  Atom.make<string | null>(null).pipe(Atom.keepAlive),
);

export function reviewRepositoryPathAtom(ref: ScopedThreadRef) {
  return repositoryPathByThread(scopedThreadKey(ref));
}

export function reviewGitRepository(
  input: Parameters<typeof resolveThreadGitRepository>[0] & { readonly threadName: string },
) {
  const { repositories, repository, resolving, cwd } = resolveThreadGitRepository(input);
  const root =
    input.threadIsRepo && input.threadCwd && (repositories.length > 0 || resolving)
      ? { repositoryPath: null, name: input.threadName, cwd: input.threadCwd }
      : null;
  return {
    options: root ? [root, ...repositories] : repositories,
    selected: resolving ? null : (repository ?? root),
    resolving,
    cwd,
  };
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
  if (preview.failed) return "failed";
  return preview.empty && repository.options.length > 0 ? "unavailable" : null;
}

/** Menu ids stay stable across repositories, but comments and file state belong to one checkout. */
export function reviewSectionForRepository<
  T extends { readonly id: string; readonly kind: string; readonly title: string },
>(section: T, repository: ReturnType<typeof reviewGitRepository>["selected"]) {
  return section.kind === "turn" || !repository?.repositoryPath
    ? section
    : {
        ...section,
        id: `${section.id}:${Hash.string(repository.cwd)}`,
        title: `${section.title} · ${repository.name}`,
      };
}

type ReviewFile = NonNullable<ReviewDiffPreviewInput["file"]>;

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
const fileFingerprintIndexes = new WeakMap<
  NonNullable<ReviewDiffPreviewSource["files"]>,
  Map<string, string | undefined>
>();

const fileKey = (path: string, previousPath: string | null) =>
  previousPath === null ? path : `${path}\0${previousPath}`;

/** The server's content fingerprint for a file, from a preview source or a patch read. */
const fileFingerprint = (source: ReviewDiffPreviewSource | undefined, file: ReviewFile) => {
  const files = source?.files;
  if (files === undefined) return undefined;
  let index = fileFingerprintIndexes.get(files);
  if (index === undefined) {
    index = new Map();
    for (const stat of files) {
      const key = fileKey(stat.path, stat.previousPath);
      if (!index.has(key)) index.set(key, stat.fingerprint);
    }
    fileFingerprintIndexes.set(files, index);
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
        const expected = fileFingerprint(
          settled.sources.find((source) => source.kind === file.sourceKind),
          file,
        );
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
            fileFingerprint(read.value, file) === expected;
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
      execute: (input: {
        request: ReviewDiffPreviewInput & { file: ReviewFile };
        cacheKey: string;
        /** The preview this patch belongs to; its revisions refresh the patch. */
        preview?: ReviewDiffPreviewInput;
      }) =>
        request(WS_METHODS.reviewGetDiffPreview, {
          ...input.request,
          includeFileFingerprints: true,
        }).pipe(
          patchReads.withPermit,
          Effect.flatMap((result) => {
            const source = result.sources.find(
              (source) => source.kind === input.request.file.sourceKind,
            );
            return source
              ? Effect.succeed(source)
              : Effect.fail(
                  new VcsUnsupportedOperationError({
                    operation: "review.diffFilePatch",
                    kind: "git",
                    detail: "Diff no longer available. Refresh the comparison.",
                  }),
                );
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
