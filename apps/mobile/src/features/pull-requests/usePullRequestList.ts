import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  editHeldPullRequestListEntries,
  meituanCodeListSignInIssue,
  pullRequestHostAnswer,
  pullRequestPartialList,
  pullRequestPendingEditsAtom,
  pullRequestPendingEditsFor,
} from "@t3tools/client-runtime/state/pull-requests";
import { RegistryContext, useAtomMount, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  MeituanCodeSignInIssue,
  PullRequestDiffStat,
  PullRequestListInput,
  PullRequestListResult,
  PullRequestListStatsInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { msg, useMessages, getMessages } from "gt-react-native";
import { use, useMemo, useState } from "react";
import { environmentCatalog } from "../../connection/catalog";
import { useStableCallback } from "../../lib/useStableCallback";

import {
  composerPullRequests,
  pullRequestListPagesFamily,
  pullRequestListPagesKey,
  pullRequestListStatsFamily,
} from "../../state/pull-requests";
import { sourceControlEnvironment } from "../../state/sourceControl";
import {
  appendPullRequestListPage,
  mergeEnvironmentPullRequestPages,
  nextPullRequestListInput,
  patchPullRequestListEntry,
  pullRequestListHead,
  readPullRequestStat,
  shownPullRequestListPages,
  scopedPullRequestListKey,
  withShownPullRequestStats,
  type EnvironmentPullRequestListEntry,
  type PullRequestListPages,
} from "./pullRequestList";

type ListTarget = { readonly environmentId: EnvironmentId; readonly input: PullRequestListInput };
type Read = <A>(atom: Atom.Atom<A>) => A;

const pageSignInFor = Atom.family((_key: string) =>
  Atom.make<{
    readonly issue: MeituanCodeSignInIssue;
    readonly head: PullRequestListResult | null;
  } | null>(null).pipe(Atom.setIdleTTL(5 * 60_000)),
);

/** The head the list query holds now, cached or answered. */
function currentHead(read: Read, target: ListTarget) {
  return AsyncResult.getOrElse(
    read(pullRequestHostAnswer(composerPullRequests.list(target))),
    () => null,
  );
}

function currentPages(read: Read, target: ListTarget): PullRequestListPages | null {
  return shownPullRequestListPages(
    read(pullRequestListPagesFamily(pullRequestListPagesKey(target))),
    currentHead(read, target),
  );
}

const sourcesFamily = Atom.family((key: string) => {
  const targets: readonly ListTarget[] = JSON.parse(key);
  return Atom.make((get) =>
    targets.map((target) => {
      const pages = currentPages(get, target);
      const pageSignIn = get(pageSignInFor(pullRequestListPagesKey(target)));
      // Per-row edit atoms cost a key and a subscription each, so rows skip them while the
      // environment has no write in flight; this read still re-derives the list when one starts.
      const editing = get(pullRequestPendingEditsAtom(target.environmentId)).length > 0;
      return {
        target,
        result: get(composerPullRequests.list(target)),
        pageSignIn:
          pageSignIn !== null && pageSignIn.head === (pages?.head ?? null)
            ? pageSignIn.issue
            : undefined,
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

function continuations(registry: AtomRegistry.AtomRegistry, targets: readonly ListTarget[]) {
  return targets.flatMap((target) => {
    const pages = currentPages((atom) => registry.get(atom), target);
    const input = pages && nextPullRequestListInput(pages, target.input);
    return pages && input ? [{ target, pages, input }] : [];
  });
}

async function loadNextPages(
  registry: AtomRegistry.AtomRegistry,
  targets: readonly ListTarget[],
  retry: boolean,
  signal: AbortSignal,
) {
  const responses = await Promise.allSettled(
    continuations(registry, targets).map(async ({ target, pages, input }) => {
      const response = await executeAtomQuery(
        registry,
        pullRequestHostAnswer(composerPullRequests.list({ ...target, input })),
        {
          signal,
          refresh: retry,
          reportFailure: false,
        },
      );
      if (signal.aborted) return;
      const pagesKey = pullRequestListPagesKey(target);
      const previous = currentPages((atom) => registry.get(atom), target) ?? pages;
      // A first-page refresh may have rebuilt the cursors while this continuation was in flight.
      if (previous.head !== pages.head) return;
      const failure = response._tag === "Failure" ? squashAtomCommandFailure(response) : undefined;
      const value = response._tag === "Success" ? response.value : pullRequestPartialList(failure);
      const signIn = meituanCodeListSignInIssue(value?.errors ?? [], failure);
      if (signIn !== undefined) {
        registry.set(pageSignInFor(pagesKey), { issue: signIn, head: pages.head });
      } else if (failure !== undefined) {
        throw failure;
      }
      const pagesAtom = pullRequestListPagesFamily(pagesKey);
      if (!value) {
        registry.set(pagesAtom, { ...previous, nextCursors: {}, truncated: false });
        return;
      }
      const errors = value.errors.filter((error) => error.meituanSignIn === undefined);
      const unrelatedError =
        errors.length > 0 ? new Error(errors.map((error) => error.message).join("\n")) : null;
      const next = appendPullRequestListPage(previous, value, input);
      const sameAsSent =
        JSON.stringify(Object.entries(input.cursors ?? pages.nextCursors).sort()) ===
        JSON.stringify(Object.entries(next.nextCursors).sort());
      if (
        !unrelatedError ||
        signIn !== undefined ||
        value.entries.length ||
        !sameAsSent ||
        next.truncated !== previous.truncated
      ) {
        registry.set(pagesAtom, next);
      }
      if (unrelatedError) throw unrelatedError;
      if (input.cursors && Object.keys(next.nextCursors).length && sameAsSent)
        throw new Error((await getMessages())(msg("Couldn't advance the list. Try again.")));
    }),
  );
  return requestErrors(responses);
}

async function refreshHeads(
  registry: AtomRegistry.AtomRegistry,
  targets: readonly ListTarget[],
  signal: AbortSignal,
) {
  const responses = await Promise.allSettled(
    targets.map(async (target) => {
      await runAtomCommand(
        registry,
        composerPullRequests.invalidate,
        { environmentId: target.environmentId, input: {} },
        { reportFailure: false },
      );
      if (signal.aborted) return;
      const response = await executeAtomQuery(
        registry,
        pullRequestHostAnswer(composerPullRequests.list(target)),
        {
          refresh: true,
          signal,
          reportFailure: false,
        },
      );
      if (signal.aborted) return;
      if (response._tag === "Failure") throw squashAtomCommandFailure(response);
      registry.set(pageSignInFor(pullRequestListPagesKey(target)), null);
      registry.set(
        pullRequestListPagesFamily(pullRequestListPagesKey(target)),
        pullRequestListHead(null, response.value),
      );
      if (meituanCodeListSignInIssue(response.value.errors) === undefined) {
        sourceControlEnvironment.clearMeituanRefreshFailure(registry, target.environmentId);
      }
    }),
  );
  return requestErrors(responses);
}

// One load of each kind per list scope. The atoms are not kept alive, so leaving a scope (a
// filter change, unmount) interrupts its load and aborts the requests.
const pageLoadFamily = Atom.family((scopeKey: string) => {
  const targets: readonly ListTarget[] = JSON.parse(scopeKey);
  return Atom.fn((retry: boolean, get) =>
    Effect.promise((signal) => loadNextPages(get.registry, targets, retry, signal)),
  );
});
const refreshLoadFamily = Atom.family((scopeKey: string) => {
  const targets: readonly ListTarget[] = JSON.parse(scopeKey);
  return Atom.fn((_: void, get) =>
    Effect.promise((signal) => refreshHeads(get.registry, targets, signal)),
  );
});

// Changes when any of the scope's environments brings up a new session.
const sessionsFamily = Atom.family((scopeKey: string) =>
  Atom.make((get) =>
    (JSON.parse(scopeKey) as readonly ListTarget[])
      .map(({ environmentId }) => get(environmentCatalog.sessionGenerationAtom(environmentId)))
      .join(),
  ),
);

const settledError = (result: AsyncResult.AsyncResult<string | null, never>) =>
  AsyncResult.isSuccess(result) && !result.waiting ? result.value : null;

export function usePullRequestList(targets: readonly ListTarget[]) {
  const messages = useMessages();
  const registry = use(RegistryContext);
  const scopeKey = JSON.stringify(targets);
  const sources = useAtomValue(sourcesFamily(scopeKey));
  const pageAtom = pageLoadFamily(scopeKey);
  const refreshAtom = refreshLoadFamily(scopeKey);
  const page = useAtomValue(pageAtom);
  const refresh = useAtomValue(refreshAtom);
  const loadError = settledError(page);

  // A page or refresh asked for while an environment was unreachable fails at once, and its
  // error stops loading on scroll. Once it is back, ask for the page again; a refresh's error is
  // stale by then because the list queries re-run on reconnect.
  // A listener alone does not compute the atom, so nothing would follow the connections.
  useAtomMount(sessionsFamily(scopeKey));
  useAtomSubscribe(sessionsFamily(scopeKey), () => {
    const pageResult = registry.get(pageAtom);
    const refreshResult = registry.get(refreshAtom);
    if (settledError(refreshResult) !== null) registry.set(refreshAtom, Atom.Reset);
    else if (settledError(pageResult) !== null && !refreshResult.waiting)
      registry.set(pageAtom, true);
  });
  useAtomSubscribe(sourcesFamily(scopeKey), (nextSources) => {
    for (const { target, result, pageSignIn } of nextSources) {
      if (
        result._tag === "Success" &&
        !result.waiting &&
        pageSignIn === undefined &&
        meituanCodeListSignInIssue(result.value.errors) === undefined
      ) {
        sourceControlEnvironment.clearMeituanRefreshFailure(registry, target.environmentId);
      }
    }
  });

  // Read from the registry, not the render: a second onEndReached before React re-renders must
  // see the load the first one started.
  const loadMore = (retry = false) => {
    const pageResult = registry.get(pageAtom);
    const refreshResult = registry.get(refreshAtom);
    if (pageResult.waiting || refreshResult.waiting) return;
    if (!retry && settledError(pageResult)) return;
    if (!continuations(registry, targets).length) return;
    registry.set(refreshAtom, Atom.Reset);
    registry.set(pageAtom, retry);
  };

  const onRefresh = () => {
    if (!targets.length || registry.get(refreshAtom).waiting) return;
    registry.set(pageAtom, Atom.Reset);
    registry.set(refreshAtom, undefined);
  };

  const data = useMemo(
    () =>
      mergeEnvironmentPullRequestPages(
        sources.flatMap(({ target, pages, stats }) =>
          pages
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
  const [visible, setVisible] = useState<{
    key: string;
    rows: readonly EnvironmentPullRequestListEntry[];
  }>({ key: scopeKey, rows: [] });
  const onViewableItemsChanged = ({
    viewableItems,
  }: {
    viewableItems: readonly { item: EnvironmentPullRequestListEntry; isViewable: boolean }[];
  }) => {
    const rows = viewableItems.filter((token) => token.isViewable).map((token) => token.item);
    setVisible((previous) =>
      previous.key === scopeKey &&
      previous.rows.map(scopedPullRequestListKey).join() ===
        rows.map(scopedPullRequestListKey).join()
        ? previous
        : { key: scopeKey, rows },
    );
  };
  const visibleRows =
    visible.key === scopeKey && visible.rows.length ? visible.rows : data.entries.slice(0, 8);
  // Visible rows carry the cached-answer overlay below. Decide which still need stats on the rows
  // without it, so a cached answer shown offline does not unmount the query that holds it.
  const withoutCachedOverlay = new Map(
    data.entries.map((row) => [scopedPullRequestListKey(row), row]),
  );
  const statsKey = JSON.stringify(
    targets.flatMap(({ environmentId }) => {
      const refs = visibleRows
        .filter((row) => {
          const base = withoutCachedOverlay.get(scopedPullRequestListKey(row)) ?? row;
          return row.environmentId === environmentId && base.additions + base.deletions === 0;
        })
        .map(({ projectId, host, target, repository, number }) => ({
          projectId,
          host,
          target,
          repository,
          number,
        }));
      return refs.length ? [{ environmentId, input: { refs } }] : [];
    }),
  );
  const statsAtom = useMemo(() => {
    const queries: readonly Parameters<typeof composerPullRequests.listStats>[0][] =
      JSON.parse(statsKey);
    return Atom.make((get) =>
      queries.map((target) => ({
        environmentId: target.environmentId,
        input: target.input,
        result: get(composerPullRequests.listStats(target)),
      })),
    );
  }, [statsKey]);
  const counts = useAtomValue(statsAtom);
  // Server answers land in pullRequestListStatsFamily; these cover a cached answer, which is
  // all an offline environment has. Scrolling makes a new stats query, which has no answer until
  // its cached rows load, so each environment keeps the answer it showed until the new one lands.
  const [shown, setShown] = useState({ counts, answers: answeredStats(counts, []) });
  if (shown.counts !== counts) setShown({ counts, answers: answeredStats(counts, shown.answers) });
  const entries = useMemo(
    () => withShownPullRequestStats(data.entries, shown.answers),
    [data.entries, shown.answers],
  );

  const updateEntry = (
    entry: EnvironmentPullRequestListEntry,
    patch: Partial<EnvironmentPullRequestListEntry>,
  ) => {
    const target = targets.find((target) => target.environmentId === entry.environmentId);
    if (!target) return;
    const pagesAtom = pullRequestListPagesFamily(pullRequestListPagesKey(target));
    const read = <A>(atom: Atom.Atom<A>) => registry.get(atom);
    const patched = patchPullRequestListEntry(
      read(pagesAtom),
      currentHead(read, target),
      entry,
      patch,
      Date.now(),
    );
    if (patched) registry.set(pagesAtom, patched);
    registry.refresh(composerPullRequests.list(target));
  };
  const meituanSignIns = new Map<EnvironmentId, MeituanCodeSignInIssue>();
  const errors = useMemo(
    () =>
      sources.flatMap(({ target, result }) => {
        if (result._tag !== "Failure") return [];
        const failure = Option.getOrUndefined(Cause.findErrorOption(result.cause));
        if (meituanCodeListSignInIssue([], failure)) return [];
        const cause = Cause.squash(result.cause);
        return [
          {
            environmentId: target.environmentId,
            projectTitle: "",
            message:
              cause instanceof Error
                ? (errorDisplayMessage(cause, messages) ?? cause.message)
                : messages(msg("Couldn't load pull requests.")),
          },
        ];
      }),
    [sources, messages],
  );
  const partialErrors = sources.flatMap(({ target, result, pageSignIn }) => {
    const failure =
      result._tag === "Failure"
        ? Option.getOrUndefined(Cause.findErrorOption(result.cause))
        : undefined;
    const partial = pullRequestPartialList(failure);
    const signIn =
      meituanCodeListSignInIssue(
        partial?.errors ??
          data.errors.filter((error) => error.environmentId === target.environmentId),
        failure,
      ) ?? pageSignIn;
    if (signIn !== undefined) meituanSignIns.set(target.environmentId, signIn);
    return (
      partial?.errors.map((error) => ({ ...error, environmentId: target.environmentId })) ?? []
    );
  });
  const reloadAfterMeituanSignIn = useStableCallback(async (environmentId: EnvironmentId) => {
    const target = targets.find((candidate) => candidate.environmentId === environmentId);
    if (!target) return true;
    const pagesKey = pullRequestListPagesKey(target);
    const previousIssue = meituanSignIns.get(environmentId);
    const response = await executeAtomQuery(
      registry,
      pullRequestHostAnswer(composerPullRequests.list(target)),
      { refresh: true, reportFailure: false },
    );
    if (response._tag === "Success") {
      registry.set(pageSignInFor(pagesKey), null);
      registry.set(pullRequestListPagesFamily(pagesKey), pullRequestListHead(null, response.value));
      return true;
    }
    const signIn = meituanCodeListSignInIssue([], squashAtomCommandFailure(response));
    if (signIn !== undefined) {
      registry.set(pageSignInFor(pagesKey), null);
      return true;
    }
    if (previousIssue !== undefined) {
      registry.set(pageSignInFor(pagesKey), {
        issue: previousIssue,
        head: currentPages((atom) => registry.get(atom), target)?.head ?? null,
      });
    }
    return false;
  });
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
  const listing = {
    ...data,
    entries,
    errors: [
      ...[...data.errors, ...partialErrors].filter((error) => error.meituanSignIn === undefined),
      ...errors,
    ],
  };
  return {
    data: listing,
    meituanSignIns,
    reloadAfterMeituanSignIn,
    entries,
    answeredHeads,
    error: errors.map((error) => error.message).join("\n") || null,
    isPending: sources.some(({ result }) => result.waiting) && !data.entries.length,
    continued: data.continued,
    loadMore,
    onRefresh,
    onViewableItemsChanged,
    updateEntry,
    refreshing: refresh.waiting,
    loadingMore: page.waiting,
    loadMoreError: loadError,
    hasMore: sources.some(
      ({ pages, target }) => pages && nextPullRequestListInput(pages, target.input),
    ),
  };
}

async function requestErrors(results: readonly PromiseSettledResult<unknown>[]) {
  const m = await getMessages();
  return (
    results
      .flatMap((result) =>
        result.status === "rejected"
          ? [
              result.reason instanceof Error
                ? (errorDisplayMessage(result.reason, m) ?? result.reason.message)
                : m(msg("Couldn't load pull requests.")),
            ]
          : [],
      )
      .join("\n") || null
  );
}

type StatsAnswer = {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestListStatsInput;
  readonly stats: readonly PullRequestDiffStat[];
};

/** Each environment's newest stats answer, or the one it had while its query has none. */
function answeredStats(
  counts: readonly {
    readonly environmentId: EnvironmentId;
    readonly input: PullRequestListStatsInput;
    readonly result: AsyncResult.AsyncResult<
      { readonly stats: readonly PullRequestDiffStat[] },
      unknown
    >;
  }[],
  previous: readonly StatsAnswer[],
): readonly StatsAnswer[] {
  const next = counts.flatMap(({ environmentId, input, result }) => {
    const kept = previous.find((answer) => answer.environmentId === environmentId);
    if (!AsyncResult.isSuccess(result)) return kept ? [kept] : [];
    return kept?.input === input && kept.stats === result.value.stats
      ? [kept]
      : [{ environmentId, input, stats: result.value.stats }];
  });
  return next.length === previous.length &&
    next.every((answer, index) => answer === previous[index])
    ? previous
    : next;
}
