import { pullRequestReferenceHostTarget } from "@t3tools/client-runtime/change-request-links";
import {
  createPullRequestEnvironmentAtoms,
  editHeldPullRequestListEntries,
  createPullRequestStackAtomFamily,
  patchPullRequestListEntries,
  pullRequestPendingEditsAtom,
  withObservedPullRequestMergeability,
} from "@t3tools/client-runtime/state/pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListInput, PullRequestRef } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentProjects } from "./projects";
import { observeAcceptedDraft, observePullRequestSummary } from "./pull-request-observations";
import {
  EMPTY_PULL_REQUEST_STATS_CACHE,
  pullRequestListHead,
  withAnsweredPullRequestStats,
  withListedPullRequests,
  type PullRequestListPages,
  type PullRequestStatsCache,
} from "../features/pull-requests/pullRequestList";

export const pullRequestListPagesKey = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestListInput;
}) => JSON.stringify([target.environmentId, target.input]);

// Which listing each pages atom holds, so an action's reply can reach the pages past its head.
const pullRequestListPagesTargets = new WeakMap<
  object,
  readonly [EnvironmentId, PullRequestListInput]
>();
/** The pages loaded past each listing's head, keyed by {@link pullRequestListPagesKey}. */
export const pullRequestListPagesFamily = Atom.family((key: string) => {
  const atom = Atom.make<PullRequestListPages | null>(null).pipe(Atom.setIdleTTL(5 * 60_000));
  pullRequestListPagesTargets.set(atom, JSON.parse(key));
  return atom;
});

/** Diff stats each environment has answered so far, so rows keep them when they scroll away. */
export const pullRequestListStatsFamily = Atom.family((_environmentId: string) =>
  Atom.make<PullRequestStatsCache>(EMPTY_PULL_REQUEST_STATS_CACHE).pipe(
    Atom.setIdleTTL(5 * 60_000),
  ),
);

export const filesViewedReadsKey = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestRef;
}) =>
  // Field by field: the query hands its answer handler a normalized reference, not the caller's.
  JSON.stringify([
    target.environmentId,
    target.input.projectId,
    target.input.host ?? null,
    target.input.repository,
    target.input.number,
  ]);

/** Completed server reads of each viewed-files query; unchanged answers are structurally shared. */
export const filesViewedReadsFamily = Atom.family((_key: string) =>
  Atom.make(0).pipe(Atom.setIdleTTL(5 * 60_000)),
);

export const composerPullRequests = createPullRequestEnvironmentAtoms(connectionAtomRuntime, {
  // Rows on pages past each listing's head; the head itself is patched where it is cached.
  actionReply: (target, reply, registry) =>
    Effect.sync(() => {
      // The patched detail keeps its old read time, which a newer saved link would outrank.
      observePullRequestSummary(registry, target.environmentId, reply);
      for (const atom of registry.getNodes().keys()) {
        const listing =
          typeof atom === "string" ? undefined : pullRequestListPagesTargets.get(atom);
        if (listing === undefined || listing[0] !== target.environmentId) continue;
        registry.update(atom as Atom.Writable<PullRequestListPages | null>, (pages) => {
          if (pages === null) return pages;
          const entries = patchPullRequestListEntries(
            listing[1],
            pages.entries,
            target.input,
            reply,
            registry.get(pullRequestPendingEditsAtom(target.environmentId)),
          );
          return entries === "refresh" || entries === pages.entries ? pages : { ...pages, entries };
        });
      }
    }),
  acceptedEdit: (target, edit, registry) =>
    Effect.sync(() => {
      const project = registry.get(
        environmentProjects.projectAtom({
          environmentId: target.environmentId,
          projectId: target.input.projectId,
        }),
      );
      const { url } = pullRequestReferenceHostTarget(target.input, project?.repositoryIdentity);
      if (url !== null && edit.isDraft !== undefined) {
        observeAcceptedDraft(registry, target.environmentId, url, edit.isDraft);
      }
      for (const atom of registry.getNodes().keys()) {
        const listing =
          typeof atom === "string" ? undefined : pullRequestListPagesTargets.get(atom);
        if (listing === undefined || listing[0] !== target.environmentId) continue;
        registry.update(atom as Atom.Writable<PullRequestListPages | null>, (pages) => {
          if (pages === null) return pages;
          const entries = editHeldPullRequestListEntries(
            listing[1],
            pages.entries,
            () => [edit],
            registry.get(pullRequestPendingEditsAtom(target.environmentId)),
          );
          return entries === pages.entries ? pages : { ...pages, entries };
        });
      }
    }),
  // A new head can change which files GitHub still counts as viewed, so the viewed-files read is
  // refreshed where the new head lands. The detail atom still holds the previous answer here.
  detail: (target, value, registry) =>
    Effect.sync(() => {
      observePullRequestSummary(registry, target.environmentId, value);
      // The head is reconciled where it is cached; pages past it hold their own rows.
      for (const atom of registry.getNodes().keys()) {
        const listing =
          typeof atom === "string" ? undefined : pullRequestListPagesTargets.get(atom);
        if (listing === undefined || listing[0] !== target.environmentId) continue;
        registry.update(atom as Atom.Writable<PullRequestListPages | null>, (pages) => {
          if (pages === null) return pages;
          const entries = withObservedPullRequestMergeability(pages.entries, target.input, value);
          return entries === pages.entries ? pages : { ...pages, entries };
        });
      }
      const previous = AsyncResult.value(registry.get(composerPullRequests.detail(target)));
      if (Option.isSome(previous) && previous.value.headSha !== value.headSha)
        registry.refresh(composerPullRequests.filesViewed(target));
    }),
  filesViewed: (target, _value, registry) =>
    Effect.sync(() =>
      registry.update(filesViewedReadsFamily(filesViewedReadsKey(target)), (reads) => reads + 1),
    ),
  list: (target, value, registry) =>
    Effect.sync(() => {
      const statsAtom = pullRequestListStatsFamily(target.environmentId);
      const { cache, refresh } = withListedPullRequests(registry.get(statsAtom), value.entries);
      registry.set(statsAtom, cache);
      for (const input of refresh)
        registry.refresh(
          composerPullRequests.listStats({ environmentId: target.environmentId, input }),
        );
      if (target.input.cursors === undefined)
        registry.update(pullRequestListPagesFamily(pullRequestListPagesKey(target)), (previous) =>
          pullRequestListHead(previous, value),
        );
    }),
  listStats: (target, value, registry) =>
    Effect.sync(() =>
      registry.update(pullRequestListStatsFamily(target.environmentId), (previous) =>
        withAnsweredPullRequestStats(previous, target.input, value.stats),
      ),
    ),
});
export const pullRequestStackAtom = createPullRequestStackAtomFamily(
  connectionAtomRuntime,
  composerPullRequests.refreshes,
);
