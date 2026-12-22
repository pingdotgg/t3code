import {
  legacyThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  composerPullRequestsFromLinks,
  filterComposerPullRequestMatches,
  withLinkedComposerPullRequestsFirst,
} from "@t3tools/shared/composerPullRequestMatches";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import { environmentSession } from "./session";
import { useEnvironmentConnection } from "./presentation";
import { mergeBranchRefPages, type VcsRefTarget } from "@t3tools/client-runtime/state/vcs";
import type {
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  ProjectId,
  ThreadPullRequestLink,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsRef,
} from "@t3tools/contracts";
import {
  createThreadSearchResultsAtomFamily,
  makeThreadSearchKey,
  THREAD_SEARCH_SETTLE_MS,
  visibleThreadSearch,
  type EnvironmentThreadSearchMatch,
  type SettledThreadSearch,
  type ThreadSearchResultsState,
  type ThreadSearchScope,
} from "@t3tools/client-runtime/state/thread-search";
import { trimAsciiWhitespace } from "@t3tools/contracts";
import { messageSearchTokens } from "@t3tools/shared/paletteSearch";
import { normalizeThreadSearchQuery } from "@t3tools/shared/String";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { appAtomRegistry } from "./atom-registry";
import { orchestrationEnvironment } from "./orchestration";
import { environmentThreadShells, olderSettledThreads, threadFamilies } from "./threads";
import { projectEnvironment } from "./projects";
import { useEnvironmentQuery } from "./query";
import { msg, useMessages } from "gt-react-native";
import { vcsEnvironment } from "./vcs";
import { composerPullRequests } from "./pull-requests";
import {
  buildCheckpointDiffTargets,
  type CheckpointDiffTarget,
} from "@t3tools/client-runtime/state/threads";
import { normalizeComposerPathSearchQuery } from "./queryTargets";

const COMPOSER_PATH_SEARCH_DEBOUNCE_MS = 200;
const COMPOSER_PATH_SEARCH_LIMIT = 20;
const THREAD_SEARCH_DEBOUNCE_MS = 120;
const THREAD_SEARCH_MULTI_ENV_DEBOUNCE_MS = 180;
const VCS_REF_LIST_LIMIT = 100;
const EMPTY_REFS: ReadonlyArray<VcsRef> = [];
const INITIAL_BRANCH_CURSORS = [undefined] as const;
const EMPTY_THREAD_SEARCH_MATCHES: ReadonlyArray<EnvironmentThreadSearchMatch> = Object.freeze([]);
const EMPTY_ARCHIVED_THREAD_SHELLS: ReadonlyArray<EnvironmentThreadShell> = Object.freeze([]);
const EMPTY_THREAD_SEARCH_ATOM = Atom.make<ThreadSearchResultsState>({
  matches: EMPTY_THREAD_SEARCH_MATCHES,
  isLoading: false,
  failed: false,
  rows: [],
  archivedMatches: EMPTY_THREAD_SEARCH_MATCHES,
  archivedThreads: EMPTY_ARCHIVED_THREAD_SHELLS,
  hasMore: false,
}).pipe(Atom.withLabel("mobile:thread-search:empty"));

const olderSettledBeforeAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(olderSettledThreads.olderSettledAtom(environmentId))?.before ?? null).pipe(
    Atom.withLabel(`mobile:older-settled-before:${environmentId}`),
  ),
);
const supportsArchivedSearchAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) => get(environmentServerConfigsAtom).get(environmentId)?.archivedThreadSearch === true,
  ).pipe(Atom.withLabel(`mobile:supports-archived-search:${environmentId}`)),
);
// Whether any of these environments leaves older settled threads out, so short queries matter.
const anyOlderSettledAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) =>
    (JSON.parse(environmentIdsKey) as ReadonlyArray<EnvironmentId>).some(
      (environmentId) => get(olderSettledBeforeAtom(environmentId)) !== null,
    ),
  ).pipe(Atom.withLabel(`mobile:any-older-settled:${environmentIdsKey}`)),
);
const anySupportsArchivedSearchAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) =>
    (JSON.parse(environmentIdsKey) as ReadonlyArray<EnvironmentId>).some((environmentId) =>
      get(supportsArchivedSearchAtom(environmentId)),
    ),
  ).pipe(Atom.withLabel(`mobile:any-supports-archived-search:${environmentIdsKey}`)),
);
const threadSearch = createThreadSearchResultsAtomFamily({
  getSearchAtom: (environmentId, input) =>
    input.archivedOnly === true || input.olderSettledBefore === undefined
      ? orchestrationEnvironment.threadSearch({ environmentId, input })
      : olderSettledThreads.searchAtom(environmentId, input),
  olderSettledBefore: olderSettledBeforeAtom,
  supportsArchivedSearch: supportsArchivedSearchAtom,
  archivedTagFilter: {
    hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
    hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
    liveThreadRefsAtom: environmentThreadShells.threadRefsAtom,
    anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  },
  labelPrefix: "mobile:thread-search",
});

export interface ComposerPathSearchTarget {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly query: string | null;
}

export function useDebouncedValue<A>(value: A, delayMs: number): A {
  const [debounced, setDebounced] = useState(value);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timer that publishes the value after the delay and clears on change
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [delayMs, value]);

  return debounced;
}

export function useComposerPullRequestSearch(input: {
  environmentId: EnvironmentId | null;
  projectId: ProjectId | null;
  repository: string | null;
  threadPullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  query: string | null;
}) {
  const query = useDebouncedValue(input.query, 180);
  const linked =
    input.projectId === null
      ? []
      : composerPullRequestsFromLinks(input.threadPullRequests ?? [], input.projectId);
  const ready =
    query === input.query &&
    query !== null &&
    input.environmentId !== null &&
    input.projectId !== null &&
    input.repository !== null;
  const numeric = query !== null && /^\d*$/.test(query);
  const list = useEnvironmentQuery(
    ready
      ? composerPullRequests.list({
          environmentId: input.environmentId!,
          input: {
            projectId: input.projectId!,
            state: "all",
            limit: 200,
            ...(!numeric && query ? { query } : {}),
          },
        })
      : null,
  );
  const number = numeric && query ? Number(query) : null;
  const hasExact = list.data?.entries.some(
    (entry) =>
      entry.number === number && entry.repository.toLowerCase() === input.repository?.toLowerCase(),
  );
  const exact = useEnvironmentQuery(
    ready && number !== null && Number.isSafeInteger(number) && number > 0 && !hasExact
      ? composerPullRequests.detail({
          environmentId: input.environmentId!,
          input: { projectId: input.projectId!, repository: input.repository!, number },
        })
      : null,
  );
  // Only the host: the URL's full repository path would not match the project's selector.
  const exactEntry = exact.data
    ? { ...exact.data, host: legacyThreadPullRequestKey(exact.data).host }
    : null;
  const entries = (() => {
    if (input.query === null || input.projectId === null || input.repository === null) return [];
    if (/^\d*$/.test(input.query)) {
      return filterComposerPullRequestMatches({
        keyOf: threadPullRequestKeyOf,
        entries: ready ? [...(exactEntry ? [exactEntry] : []), ...(list.data?.entries ?? [])] : [],
        linked,
        projectId: input.projectId,
        repository: input.repository,
        query: input.query,
        limit: 20,
      });
    }
    if (!ready) {
      return withLinkedComposerPullRequestsFirst({
        keyOf: threadPullRequestKeyOf,
        matches: [],
        linked,
        query: input.query,
        limit: 20,
      });
    }
    const words = foldPullRequestCompletionSearch(query ?? "")
      .split(/\s+/)
      .filter(Boolean);
    const found = [...(exactEntry ? [exactEntry] : []), ...(list.data?.entries ?? [])].filter(
      (entry) =>
        entry.projectId === input.projectId &&
        entry.repository.toLowerCase() === input.repository?.toLowerCase() &&
        words.every((word) =>
          foldPullRequestCompletionSearch(
            `${entry.title} ${entry.headBranch} ${entry.baseBranch}`,
          ).includes(word),
        ),
    );
    const unique = new Map<string, (typeof found)[number]>();
    for (const entry of found) {
      const key = threadPullRequestKeyOf(entry);
      if (!unique.has(key)) unique.set(key, entry);
    }
    return withLinkedComposerPullRequestsFirst({
      keyOf: threadPullRequestKeyOf,
      matches: [...unique.values()].sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      ),
      linked,
      query: query ?? "",
      limit: 20,
    });
  })();
  return {
    entries,
    isPending: input.query !== null && (query !== input.query || list.isPending || exact.isPending),
    error: list.error ?? list.data?.errors[0]?.message ?? exact.error,
  };
}

/**
 * Server matches for a thread search: message hits, and on environments that leave older settled
 * threads out of the shell, the rows of the best older matches, mounted into the thread list while
 * they show so the caller's own ranking finds them.
 */
export function useThreadSearch(
  environmentIds: ReadonlyArray<EnvironmentId>,
  query: string,
  scope: ThreadSearchScope = {},
): {
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly archivedMatches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly archivedThreads: ReadonlyArray<EnvironmentThreadShell>;
  /** The query `matches` are for, which lags the typed one while a search runs. */
  readonly query: string;
  readonly isPending: boolean;
  /** False until the final response (or settle window) has rendered once, so all timely environments rank fairly. */
  readonly isSettled: boolean;
  /** No environment could run the search for the current query, so an empty result is not "no matches". */
  readonly failed: boolean;
  /** Threads past the shown ones match too. */
  readonly hasMore: boolean;
  /** The rest was already asked for, so what `hasMore` still leaves out takes a longer query. */
  readonly isExpanded: boolean;
  readonly showMore: () => void;
} {
  // A pasted wall of text searches by its start rather than failing the request.
  const normalizedQuery = normalizeThreadSearchQuery(query);
  const scopedEnvironmentIds =
    scope.projectIdsByEnvironment === undefined
      ? environmentIds
      : environmentIds.filter(
          (environmentId) => (scope.projectIdsByEnvironment?.[environmentId]?.length ?? 0) > 0,
        );
  const debouncedQuery = useDebouncedValue(
    normalizedQuery,
    scopedEnvironmentIds.length > 1
      ? THREAD_SEARCH_MULTI_ENV_DEBOUNCE_MS
      : THREAD_SEARCH_DEBOUNCE_MS,
  );
  const scopedEnvKey = JSON.stringify(scopedEnvironmentIds);
  const anyOlderSettled = useAtomValue(anyOlderSettledAtom(scopedEnvKey));
  const anySupportsArchived = useAtomValue(anySupportsArchivedSearchAtom(scopedEnvKey));
  const hasMessageToken = messageSearchTokens(normalizedQuery).long.length > 0;
  // Messages need a word of three or more letters; older settled and archived titles match from two.
  const canSearch =
    scopedEnvironmentIds.length > 0 &&
    (scope.archivedOnly === true
      ? anySupportsArchived && hasMessageToken
      : (scope.titlesOnly !== true && hasMessageToken) ||
        (anyOlderSettled && normalizedQuery.length >= 2) ||
        (scope.includeArchived === true && anySupportsArchived && normalizedQuery.length >= 2));
  const settledQuery = canSearch && normalizedQuery === debouncedQuery ? debouncedQuery : null;
  const [expandedQuery, setExpandedQuery] = useState<string | null>(null);
  const showMore = useCallback(() => setExpandedQuery(normalizedQuery), [normalizedQuery]);
  const searchKeyOf = (searchQuery: string) =>
    makeThreadSearchKey(
      environmentIds,
      searchQuery,
      searchQuery === expandedQuery ? { ...scope, expanded: true } : scope,
    );
  const searchKey = settledQuery === null ? null : searchKeyOf(settledQuery);
  const result = useAtomValue(
    searchKey === null ? EMPTY_THREAD_SEARCH_ATOM : threadSearch.results(searchKey),
  );
  const isPending = canSearch && (normalizedQuery !== debouncedQuery || result.isLoading);
  const failed = settledQuery !== null && !result.isLoading && result.failed;
  const scopeKey = makeThreadSearchKey(environmentIds, "", scope);
  // What fast environments returned shows without waiting for a slow one;
  // callers keep shown rows in place with `nextShownOrder`.
  const ready =
    settledQuery !== null &&
    (!result.isLoading ||
      result.matches.length > 0 ||
      result.rows.length > 0 ||
      result.archivedMatches.length > 0 ||
      result.archivedThreads.length > 0)
      ? {
          scopeKey,
          query: settledQuery,
          matches: result.matches,
          archivedMatches: result.archivedMatches,
          archivedThreads: result.archivedThreads,
        }
      : null;
  // Kept from earlier renders: React's pattern for information from previous renders.
  const [previous, setPrevious] = useState<SettledThreadSearch | null>(null);
  if (
    ready !== null &&
    (previous?.scopeKey !== ready.scopeKey ||
      previous?.matches !== ready.matches ||
      previous?.archivedMatches !== ready.archivedMatches ||
      previous?.archivedThreads !== ready.archivedThreads)
  ) {
    setPrevious(ready);
  }
  const visible = canSearch
    ? visibleThreadSearch(normalizedQuery, ready, previous, scopeKey)
    : {
        query: "",
        matches: EMPTY_THREAD_SEARCH_MATCHES,
        archivedMatches: EMPTY_THREAD_SEARCH_MATCHES,
        archivedThreads: EMPTY_ARCHIVED_THREAD_SHELLS,
      };
  // The shown results' rows stay mounted until newer results replace them.
  const shownKey = visible.query === "" ? null : searchKeyOf(visible.query);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  if (settledKey !== null && settledKey !== shownKey) {
    setSettledKey(null);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the shown search results' rows into the shared thread registry until newer results replace them
  useEffect(() => {
    if (shownKey === null) return;
    const environments = (JSON.parse(shownKey) as [ReadonlyArray<EnvironmentId>])[0];
    const releases = environments.map((environmentId) =>
      threadFamilies.mountRows(
        appAtomRegistry,
        environmentId,
        `search:${shownKey}`,
        threadSearch.rows(shownKey, environmentId),
      ),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [shownKey]);
  const isShowingCurrentSearch = shownKey !== null && shownKey === searchKey;
  // Lock lags by one macrotask after loading ends (so the final environment and
  // any mounted older-settled rows rank unlocked first) or after the settle window.
  const settleDelayMs =
    !isShowingCurrentSearch || settledKey === shownKey
      ? null
      : result.isLoading
        ? THREAD_SEARCH_SETTLE_MS
        : 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- locks multi-environment result order after the final response renders or the settle window expires
  useEffect(() => {
    if (settleDelayMs === null || shownKey === null) return;
    const timer = setTimeout(() => {
      setSettledKey(shownKey);
    }, settleDelayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [settleDelayMs, shownKey]);
  // Rows on screen stay put while the rest arrive below them.
  const isSettled =
    shownKey !== null && (settledKey === shownKey || visible.query === expandedQuery);
  return {
    matches: visible.matches,
    archivedMatches: visible.archivedMatches ?? EMPTY_THREAD_SEARCH_MATCHES,
    archivedThreads: visible.archivedThreads ?? EMPTY_ARCHIVED_THREAD_SHELLS,
    query: visible.query,
    isPending,
    isSettled,
    failed,
    hasMore: isShowingCurrentSearch && result.hasMore,
    isExpanded: scope.expanded === true || normalizedQuery === expandedQuery,
    showMore,
  };
}

export function useBranches(input: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly query?: string | null;
}) {
  const query = trimAsciiWhitespace(input.query ?? "");
  return useEnvironmentQuery(
    input.environmentId !== null && input.cwd !== null
      ? vcsEnvironment.listRefs({
          environmentId: input.environmentId,
          input: {
            cwd: input.cwd,
            ...(query.length > 0 ? { query } : {}),
            limit: VCS_REF_LIST_LIMIT,
          },
        })
      : null,
  );
}

export function usePaginatedBranches(
  target: VcsRefTarget & { readonly refKind?: VcsListRefsInput["refKind"] },
) {
  const resolve = useMessages();
  const query = trimAsciiWhitespace(target.query ?? "");
  const { refKind } = target;
  const targetKey =
    target.environmentId !== null && target.cwd !== null
      ? JSON.stringify([target.environmentId, target.cwd, query, refKind])
      : null;
  const [pagination, setPagination] = useState<{
    readonly targetKey: string | null;
    readonly cursors: ReadonlyArray<number | undefined>;
  }>({
    targetKey,
    cursors: INITIAL_BRANCH_CURSORS,
  });
  const cursors = pagination.targetKey === targetKey ? pagination.cursors : INITIAL_BRANCH_CURSORS;
  const pageAtoms = useMemo(
    () =>
      target.environmentId !== null && target.cwd !== null
        ? cursors.map((cursor) =>
            vcsEnvironment.listRefs({
              environmentId: target.environmentId!,
              input: {
                cwd: target.cwd!,
                ...(query.length > 0 ? { query } : {}),
                ...(cursor === undefined ? {} : { cursor }),
                ...(refKind === undefined ? {} : { refKind }),
                limit: VCS_REF_LIST_LIMIT,
              },
            }),
          )
        : [],
    [target.environmentId, target.cwd, query, refKind, cursors],
  );
  const pagesAtom = useMemo(
    () =>
      Atom.make((get) => pageAtoms.map((atom) => get(atom))).pipe(
        Atom.withLabel(`mobile:vcs-ref-pages:${targetKey ?? "empty"}`),
      ),
    [pageAtoms, targetKey],
  );
  const results = useAtomValue(pagesAtom);
  const values = results.flatMap((result) => {
    const value = AsyncResult.getOrElse(result, () => null);
    return value === null ? [] : [value];
  });
  const first = values[0] ?? null;
  const last = values.at(-1) ?? null;
  const data: VcsListRefsResult | null =
    first === null || last === null
      ? null
      : {
          refs: mergeBranchRefPages(values),
          isRepo: first.isRepo,
          hasPrimaryRemote: first.hasPrimaryRemote,
          nextCursor: last.nextCursor,
          totalCount: Math.max(...values.map((value) => value.totalCount)),
        };
  const failed = results.find((result) => result._tag === "Failure");
  const isPending = results.some((result) => result.waiting);
  // A new search keeps showing the last refs from the same checkout until its first page arrives.
  const sourceKey = targetKey === null ? null : JSON.stringify([target.environmentId, target.cwd]);
  const [settled, setSettled] = useState<{
    readonly sourceKey: string;
    readonly results: typeof results;
    readonly data: VcsListRefsResult;
  } | null>(null);
  if (data !== null && sourceKey !== null && settled?.results !== results) {
    setSettled({ sourceKey, results, data });
  }
  const shownData =
    data === null && isPending && failed === undefined && settled?.sourceKey === sourceKey
      ? settled.data
      : data;
  const lastResult = results.at(-1);
  const isFetchingNextPage =
    results.length > 1 &&
    lastResult?.waiting === true &&
    Option.isNone(AsyncResult.value(lastResult));
  const error =
    failed?._tag === "Failure"
      ? (() => {
          const cause = Cause.squash(failed.cause);
          return cause instanceof Error && cause.message.trim().length > 0
            ? cause.message
            : resolve(msg("Failed to load refs."));
        })()
      : null;
  const refresh = () => {
    const firstPage = pageAtoms[0];
    setPagination({ targetKey, cursors: INITIAL_BRANCH_CURSORS });
    if (firstPage !== undefined) {
      appAtomRegistry.refresh(firstPage);
    }
  };
  const loadNext = () => {
    if (targetKey === null || data?.nextCursor === null || data?.nextCursor === undefined) {
      return;
    }
    setPagination((current) => {
      const currentCursors =
        current.targetKey === targetKey ? current.cursors : INITIAL_BRANCH_CURSORS;
      return currentCursors.includes(data.nextCursor!)
        ? { targetKey, cursors: currentCursors }
        : { targetKey, cursors: [...currentCursors, data.nextCursor!] };
    });
  };

  return {
    data: shownData,
    refs: shownData?.refs ?? EMPTY_REFS,
    error,
    isPending,
    isFetchingNextPage,
    refresh,
    loadNext,
  };
}

export function useComposerPathSearch(target: ComposerPathSearchTarget) {
  const resolve = useMessages();
  const query = normalizeComposerPathSearchQuery(target.query);
  const normalizedTarget = { environmentId: target.environmentId, cwd: target.cwd, query };
  const debouncedTarget = useDebouncedValue(normalizedTarget, COMPOSER_PATH_SEARCH_DEBOUNCE_MS);
  const fileAccessSession = useEnvironmentQuery(
    debouncedTarget.environmentId === null
      ? null
      : environmentSession.sessionStateAtom(debouncedTarget.environmentId),
  );
  const fileEnvironment = useEnvironmentConnection(debouncedTarget.environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    resolve,
  );
  const { canReadFiles } = fileAccess;
  const searchTarget =
    debouncedTarget.environmentId !== null &&
    debouncedTarget.cwd !== null &&
    debouncedTarget.query !== null
      ? {
          environmentId: debouncedTarget.environmentId,
          input: {
            cwd: debouncedTarget.cwd,
            query: debouncedTarget.query.slice(0, 256).replace(/[\uD800-\uDBFF]$/, ""),
            limit: COMPOSER_PATH_SEARCH_LIMIT,
          },
        }
      : null;
  const result = useEnvironmentQuery(
    canReadFiles && searchTarget !== null ? projectEnvironment.searchEntries(searchTarget) : null,
  );
  const hasTarget = searchTarget !== null;
  const isSameCheckout =
    normalizedTarget.environmentId === debouncedTarget.environmentId &&
    normalizedTarget.cwd === debouncedTarget.cwd;
  // A new query keeps showing the last entries from the same checkout until its answer arrives.
  const sourceKey =
    searchTarget === null
      ? null
      : JSON.stringify([searchTarget.environmentId, searchTarget.input.cwd]);
  const [settled, setSettled] = useState<{
    readonly sourceKey: string;
    readonly data: NonNullable<typeof result.data>;
  } | null>(null);
  if (result.data !== null && sourceKey !== null && settled?.data !== result.data) {
    setSettled({ sourceKey, data: result.data });
  }
  const shownData =
    result.data === null && result.isPending && !result.error && settled?.sourceKey === sourceKey
      ? settled.data
      : result.data;

  return {
    // Entries from another checkout must not be offered while the new one is debounced.
    entries: isSameCheckout ? (shownData?.entries ?? []) : [],
    error:
      !hasTarget || fileAccess.isPending
        ? null
        : canReadFiles
          ? result.error
          : (fileAccess.error ?? resolve(msg("This connection cannot search host files."))),
    isPending:
      !isSameCheckout ||
      normalizedTarget.query !== debouncedTarget.query ||
      (hasTarget && (fileAccess.isPending || result.isPending)),
    refresh: result.refresh,
  };
}

export function useCheckpointDiff(target: CheckpointDiffTarget) {
  const targets = buildCheckpointDiffTargets(target);
  const fullThread = useEnvironmentQuery(
    targets.fullThread === null
      ? null
      : orchestrationEnvironment.fullThreadDiff(targets.fullThread),
  );
  const turn = useEnvironmentQuery(
    targets.turn === null ? null : orchestrationEnvironment.turnDiff(targets.turn),
  );
  return targets.fullThread === null ? turn : fullThread;
}

export function useTurnItemDetail(
  target: {
    readonly environmentId: EnvironmentId;
    readonly row: OrchestrationV2ProjectedTurnItem;
  } | null,
) {
  return useEnvironmentQuery(
    target === null
      ? null
      : orchestrationEnvironment.turnItem({
          environmentId: target.environmentId,
          input: {
            threadId: target.row.sourceThreadId,
            itemId: target.row.sourceItemId,
            revision: turnItemDetailRevision(target.row.item),
          },
        }),
  );
}
