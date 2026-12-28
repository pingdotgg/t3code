import { useAtomMount, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  editHeldPullRequestListEntries,
  pullRequestHostAnswer,
  pullRequestPendingEditsAtom,
  pullRequestPendingEditsFor,
  reloadStalePullRequestListPages,
} from "@t3tools/client-runtime/state/pull-requests";
import {
  executeAtomQuery,
  isAwaitingAnswer,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDiffStat } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { environmentCatalog } from "../../state/environments.ts";
import {
  type ForgeEnvironment,
  formatQueryError,
  type PullRequestListTarget,
  pullRequestListPagesFamily,
  pullRequestListPagesKey,
  pullRequestListStatsFamily,
  pullRequests,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  appendPullRequestListPage,
  mergeEnvironmentPullRequestPages,
  nextPullRequestListInput,
  type PullRequestListPages,
  pullRequestListHead,
  readPullRequestStat,
  shownPullRequestListPages,
  withShownPullRequestStats,
} from "./pullRequestList.ts";

// Keep diff-stat backfills small so a single list render never saturates the host with 100 lookups.
const STATS_BATCH_SIZE = 15;

type Read = <A>(atom: Atom.Atom<A>) => A;

/** The head the list query holds now, cached or answered. */
function currentHead(read: Read, target: PullRequestListTarget) {
  return AsyncResult.getOrElse(read(pullRequestHostAnswer(pullRequests.list(target))), () => null);
}

function currentPages(read: Read, target: PullRequestListTarget): PullRequestListPages | null {
  return shownPullRequestListPages(
    read(pullRequestListPagesFamily(pullRequestListPagesKey(target))),
    currentHead(read, target),
  );
}

const sourcesFamily = Atom.family((key: string) => {
  const targets: ReadonlyArray<PullRequestListTarget> = JSON.parse(key);
  return Atom.make((get) =>
    targets.map((target) => {
      const pages = currentPages(get, target);
      const editing = get(pullRequestPendingEditsAtom(target.environmentId)).length > 0;
      return {
        target,
        result: get(pullRequests.list(target)),
        pages:
          pages === null
            ? null
            : {
                ...pages,
                entries: editHeldPullRequestListEntries(target.input, pages.entries, (entry) =>
                  editing ? get(pullRequestPendingEditsFor(target.environmentId, entry)) : [],
                ),
              },
        stats: get(pullRequestListStatsFamily(target.environmentId)),
      };
    }),
  );
});

function continuations(
  registry: AtomRegistry.AtomRegistry,
  targets: ReadonlyArray<PullRequestListTarget>,
) {
  return targets.flatMap((target) => {
    const pages = currentPages((atom) => registry.get(atom), target);
    const input = pages && nextPullRequestListInput(pages, target.input);
    return pages && input ? [{ target, pages, input }] : [];
  });
}

async function loadNextPages(
  registry: AtomRegistry.AtomRegistry,
  targets: ReadonlyArray<PullRequestListTarget>,
  retry: boolean,
  signal: AbortSignal,
) {
  const responses = await Promise.allSettled(
    continuations(registry, targets).map(async ({ target, pages, input }) => {
      const response = await executeAtomQuery(
        registry,
        pullRequestHostAnswer(pullRequests.list({ ...target, input })),
        {
          signal,
          refresh: retry,
          reportFailure: false,
        },
      );
      if (signal.aborted) return;
      if (response._tag === "Failure") throw squashAtomCommandFailure(response);
      const pagesAtom = pullRequestListPagesFamily(pullRequestListPagesKey(target));
      const next = appendPullRequestListPage(
        currentPages((atom) => registry.get(atom), target) ?? pages,
        response.value,
        input,
      );
      const sameAsSent =
        JSON.stringify(Object.entries(input.cursors ?? pages.nextCursors).sort()) ===
        JSON.stringify(Object.entries(next.nextCursors).sort());
      if (response.value.errors.length > 0) {
        if (
          response.value.entries.length > 0 ||
          !sameAsSent ||
          next.truncated !== pages.truncated
        ) {
          registry.set(pagesAtom, next);
        }
        throw new Error(response.value.errors.map((error) => error.message).join("\n"));
      }
      registry.set(pagesAtom, next);
      if (input.cursors && Object.keys(next.nextCursors).length > 0 && sameAsSent) {
        throw new Error(mNow(msg("Couldn't advance the list. Try again.")));
      }
    }),
  );
  return requestErrors(responses);
}

async function refreshHeads(
  registry: AtomRegistry.AtomRegistry,
  targets: ReadonlyArray<PullRequestListTarget>,
  signal: AbortSignal,
) {
  const responses = await Promise.allSettled(
    targets.map(async (target) => {
      await runAtomCommand(
        registry,
        pullRequests.invalidate,
        { environmentId: target.environmentId, input: {} },
        { reportFailure: false },
      );
      if (signal.aborted) return;
      const response = await executeAtomQuery(
        registry,
        pullRequestHostAnswer(pullRequests.list(target)),
        {
          refresh: true,
          signal,
          reportFailure: false,
        },
      );
      if (signal.aborted) return;
      if (response._tag === "Failure") throw squashAtomCommandFailure(response);
      registry.set(
        pullRequestListPagesFamily(pullRequestListPagesKey(target)),
        pullRequestListHead(null, response.value),
      );
    }),
  );
  return requestErrors(responses);
}

const pageLoadFamily = Atom.family((scopeKey: string) => {
  const targets: ReadonlyArray<PullRequestListTarget> = JSON.parse(scopeKey);
  return Atom.fn((retry: boolean, get) =>
    Effect.promise((signal) => loadNextPages(get.registry, targets, retry, signal)),
  );
});

const refreshLoadFamily = Atom.family((scopeKey: string) => {
  const targets: ReadonlyArray<PullRequestListTarget> = JSON.parse(scopeKey);
  return Atom.fn((_: void, get) =>
    Effect.promise((signal) => refreshHeads(get.registry, targets, signal)),
  );
});

const reloadFamily = Atom.family((scopeKey: string) => {
  const targets: ReadonlyArray<PullRequestListTarget> = JSON.parse(scopeKey);
  return Atom.fn((_: void, get) =>
    Effect.promise((signal) =>
      reloadStalePullRequestListPages(
        get.registry,
        targets,
        {
          list: pullRequests.list,
          pages: (target) => pullRequestListPagesFamily(pullRequestListPagesKey(target)),
        },
        signal,
      ),
    ),
  );
});

// Changes when any of the scope's lists answers with a new head.
const headsFamily = Atom.family((scopeKey: string) =>
  Atom.make((get) =>
    (JSON.parse(scopeKey) as ReadonlyArray<PullRequestListTarget>).map((target) =>
      currentHead(get, target),
    ),
  ),
);

const sessionsFamily = Atom.family((scopeKey: string) =>
  Atom.make((get) =>
    (JSON.parse(scopeKey) as ReadonlyArray<PullRequestListTarget>)
      .map(({ environmentId }) => get(environmentCatalog.sessionGenerationAtom(environmentId)))
      .join(),
  ),
);

const statsBatchFamily = Atom.family((key: string) => {
  const queries: ReadonlyArray<Parameters<typeof pullRequests.listStats>[0]> = JSON.parse(key);
  return Atom.make((get) =>
    queries.map((target) => ({
      environmentId: target.environmentId,
      result: get(pullRequests.listStats(target)),
    })),
  );
});

const settledError = (result: AsyncResult.AsyncResult<string | null, never>) =>
  AsyncResult.isSuccess(result) && !result.waiting ? result.value : null;

export function usePullRequestList(
  targets: ReadonlyArray<PullRequestListTarget>,
  environments: ReadonlyArray<ForgeEnvironment>,
) {
  const m = useMessages();
  const scopeKey = JSON.stringify(targets);
  const sources = useAtomValue(sourcesFamily(scopeKey));
  const pageAtom = pageLoadFamily(scopeKey);
  const refreshAtom = refreshLoadFamily(scopeKey);
  const page = useAtomValue(pageAtom);
  const refresh = useAtomValue(refreshAtom);
  const loadMoreError = settledError(page);

  // Retry a failed pagination load once any target environment reconnects.
  useAtomMount(sessionsFamily(scopeKey));
  useAtomSubscribe(sessionsFamily(scopeKey), () => {
    const pageResult = appAtomRegistry.get(pageAtom);
    const refreshResult = appAtomRegistry.get(refreshAtom);
    if (settledError(refreshResult) !== null) appAtomRegistry.set(refreshAtom, Atom.Reset);
    else if (settledError(pageResult) !== null && !refreshResult.waiting) {
      appAtomRegistry.set(pageAtom, true);
    }
  });

  // A head that refreshes on its own (a reconnect, an action) says nothing about the pages loaded
  // after it, so those are read again. Pull to refresh starts over from the head instead.
  const reloadAtom = reloadFamily(scopeKey);
  useAtomMount(reloadAtom);
  useAtomMount(headsFamily(scopeKey));
  const reloadStale = () => {
    if (appAtomRegistry.get(refreshAtom).waiting || appAtomRegistry.get(reloadAtom).waiting) return;
    if (
      targets.some((target) => currentPages((atom) => appAtomRegistry.get(atom), target)?.stale)
    ) {
      appAtomRegistry.set(reloadAtom, undefined);
    }
  };
  useAtomSubscribe(headsFamily(scopeKey), reloadStale);
  // A head that arrived while a reload ran was skipped above: its list is still stale.
  useAtomSubscribe(reloadAtom, reloadStale);

  const loadMore = (retry = false) => {
    const pageResult = appAtomRegistry.get(pageAtom);
    const refreshResult = appAtomRegistry.get(refreshAtom);
    if (pageResult.waiting || refreshResult.waiting || appAtomRegistry.get(reloadAtom).waiting) {
      return;
    }
    if (!retry && settledError(pageResult) !== null) return;
    if (continuations(appAtomRegistry, targets).length === 0) return;
    appAtomRegistry.set(refreshAtom, Atom.Reset);
    appAtomRegistry.set(pageAtom, retry);
  };

  const onRefresh = () => {
    if (targets.length === 0 || appAtomRegistry.get(refreshAtom).waiting) return;
    appAtomRegistry.set(pageAtom, Atom.Reset);
    appAtomRegistry.set(refreshAtom, undefined);
  };

  const hasListing = sources.some(({ pages }) => pages !== null);
  const data = useMemo(
    () =>
      mergeEnvironmentPullRequestPages(
        sources.flatMap(({ target, pages, stats }) =>
          pages !== null
            ? [
                {
                  environmentId: target.environmentId,
                  pages: {
                    ...pages,
                    entries: pages.entries.map((entry) => {
                      const stat = readPullRequestStat(stats.stats, entry);
                      return stat
                        ? { ...entry, additions: stat.additions, deletions: stat.deletions }
                        : entry;
                    }),
                  },
                },
              ]
            : [],
        ),
      ),
    [sources],
  );

  // Backfill diff stats in small batches; rows already answered into `pullRequestListStatsFamily`
  // stay skipped even if their diff is 0/0.
  const statsKey = useMemo(
    () =>
      JSON.stringify(
        sources.flatMap(({ target, stats }) => {
          const refs = data.entries
            .filter(
              (entry) =>
                entry.environmentId === target.environmentId &&
                entry.additions + entry.deletions === 0 &&
                readPullRequestStat(stats.stats, entry) === undefined,
            )
            .slice(0, STATS_BATCH_SIZE)
            .map(({ projectId, host, repository, number }) => ({
              projectId,
              host,
              repository,
              number,
            }));
          return refs.length > 0 ? [{ environmentId: target.environmentId, input: { refs } }] : [];
        }),
      ),
    [data.entries, sources],
  );
  const counts = useAtomValue(statsBatchFamily(statsKey));
  const [shown, setShown] = useState({ counts, answers: answeredStats(counts, []) });
  if (shown.counts !== counts) setShown({ counts, answers: answeredStats(counts, shown.answers) });
  const entries = useMemo(
    () => withShownPullRequestStats(data.entries, shown.answers),
    [data.entries, shown.answers],
  );

  const failures = useMemo(
    () =>
      sources.flatMap(({ target, result }) => {
        if (result._tag !== "Failure") return [];
        return [
          m(
            msg`${{
              environment:
                environments.find((env) => env.environmentId === target.environmentId)?.label ??
                m(msg("Environment")),
            }}: ${{ error: formatQueryError(result.cause, m) }}`,
          ),
        ];
      }),
    [environments, m, sources],
  );

  const answeredHeads = useMemo(
    () =>
      sources.flatMap(({ target, result, pages }) =>
        pages === null || result._tag === "Failure"
          ? []
          : [
              {
                environmentId: target.environmentId,
                projectId: target.input.projectId,
                projectIds: target.input.projectIds,
                head: pages.head,
              },
            ],
      ),
    [sources],
  );
  const listing = useMemo(
    () => (hasListing ? { ...data, entries } : null),
    [data, entries, hasListing],
  );
  const hasMore = sources.some(
    ({ pages, target }) => pages !== null && nextPullRequestListInput(pages, target.input) !== null,
  );
  const waiting = sources.some(
    ({ result }) => result._tag === "Initial" || isAwaitingAnswer(result),
  );

  return {
    listing,
    answeredHeads,
    failures,
    waiting,
    refreshing: refresh.waiting,
    loadingMore: page.waiting,
    loadMoreError,
    hasMore,
    loadMore,
    onRefresh,
  };
}

function requestErrors(results: ReadonlyArray<PromiseSettledResult<unknown>>) {
  return (
    results
      .flatMap((result) =>
        result.status === "rejected"
          ? [
              result.reason instanceof Error
                ? (errorDisplayMessage(result.reason, mNow) ?? result.reason.message)
                : mNow(msg("Couldn't load pull requests.")),
            ]
          : [],
      )
      .join("\n") || null
  );
}

type StatsAnswer = {
  readonly environmentId: EnvironmentId;
  readonly stats: ReadonlyArray<PullRequestDiffStat>;
};

/** Each environment's newest stats answer, or the one it had while its query has none. */
function answeredStats(
  counts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: AsyncResult.AsyncResult<
      { readonly stats: ReadonlyArray<PullRequestDiffStat> },
      unknown
    >;
  }>,
  previous: ReadonlyArray<StatsAnswer>,
): ReadonlyArray<StatsAnswer> {
  const next = counts.flatMap(({ environmentId, result }) => {
    const kept = previous.find((answer) => answer.environmentId === environmentId);
    if (!AsyncResult.isSuccess(result)) return kept ? [kept] : [];
    return kept?.stats === result.value.stats
      ? [kept]
      : [{ environmentId, stats: result.value.stats }];
  });
  return next.length === previous.length &&
    next.every((answer, index) => answer === previous[index])
    ? previous
    : next;
}
