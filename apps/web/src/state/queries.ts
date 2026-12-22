import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { useMessages, msg } from "gt-react";
import {
  type CheckpointDiffTarget,
  type ComposerPathSearchTarget,
} from "@t3tools/client-runtime/state/threads";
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
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  ProjectSearchContentsError,
  PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH,
  trimAsciiWhitespace,
} from "@t3tools/contracts";
import { messageSearchTokens } from "@t3tools/shared/paletteSearch";
import { normalizeThreadSearchQuery } from "@t3tools/shared/String";
import { mergeBranchRefPages, type VcsRefTarget } from "@t3tools/client-runtime/state/vcs";
import type {
  EnvironmentId,
  OrchestrationV2GetTurnItemResult,
  ProjectContentMatch,
  ProjectEntry,
  ProjectEntryKind,
  ThreadId,
  TurnItemId,
  VcsListRefsResult,
  VcsRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useEffect, useState } from "react";

import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useFilesystemReadAccess } from "./filesystem";
import { orchestrationEnvironment } from "./orchestration";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentThreadShells, olderSettledThreads, threadFamilies } from "./threads";
import { isPaginatedBranchesNextPagePending } from "./paginatedBranches";
import { projectContentSearch, projectEnvironment } from "./projects";
import { useEnvironmentQuery } from "./query";
import { vcsEnvironment } from "./vcs";

const PROJECT_PATH_SEARCH_DEBOUNCE_MS = 120;
const COMPOSER_PATH_SEARCH_LIMIT = 80;
const PROJECT_CONTENT_SEARCH_DEBOUNCE_MS = 120;
const PROJECT_CONTENT_SEARCH_LIMIT = 500;
const PROJECT_CONTENT_SEARCH_SCAN_RETRY_MS = 30_000;
const isProjectSearchContentsError = Schema.is(ProjectSearchContentsError);
const THREAD_SEARCH_DEBOUNCE_MS = 120;
const THREAD_SEARCH_MULTI_ENV_DEBOUNCE_MS = 180;
const VCS_REF_LIST_LIMIT = 100;
const EMPTY_REFS: ReadonlyArray<VcsRef> = [];
const EMPTY_PROJECT_ENTRIES: ReadonlyArray<ProjectEntry> = [];
const EMPTY_CONTENT_MATCHES: ReadonlyArray<ProjectContentMatch> = [];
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
}).pipe(Atom.withLabel("web:thread-search:empty"));

const olderSettledBeforeAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(olderSettledThreads.olderSettledAtom(environmentId))?.before ?? null).pipe(
    Atom.withLabel(`web:older-settled-before:${environmentId}`),
  ),
);
const supportsArchivedSearchAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.archivedThreadSearch ===
      true,
  ).pipe(Atom.withLabel(`web:supports-archived-search:${environmentId}`)),
);
// Whether any of these environments leaves older settled threads out, so short queries matter.
const anyOlderSettledAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) =>
    (JSON.parse(environmentIdsKey) as ReadonlyArray<EnvironmentId>).some(
      (environmentId) => get(olderSettledBeforeAtom(environmentId)) !== null,
    ),
  ).pipe(Atom.withLabel(`web:any-older-settled:${environmentIdsKey}`)),
);
const anySupportsArchivedSearchAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) =>
    (JSON.parse(environmentIdsKey) as ReadonlyArray<EnvironmentId>).some((environmentId) =>
      get(supportsArchivedSearchAtom(environmentId)),
    ),
  ).pipe(Atom.withLabel(`web:any-supports-archived-search:${environmentIdsKey}`)),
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
  labelPrefix: "web:thread-search",
});

export function useDebouncedValue<A>(value: A, delayMs: number): A {
  const [debounced, setDebounced] = useState(value);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounce timer that publishes the value after delayMs
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [delayMs, value]);

  return debounced;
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
  const [mountedKey, setMountedKey] = useState<string | null>(null);
  // Rows reach callers' shells only once mounted, so the search stays pending until then.
  const isPending =
    canSearch &&
    (normalizedQuery !== debouncedQuery ||
      result.isLoading ||
      (result.rows.length > 0 && mountedKey !== searchKey));
  const [settledKey, setSettledKey] = useState<string | null>(null);
  if (settledKey !== null && settledKey !== shownKey) {
    setSettledKey(null);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the shown search results' rows into the thread family registry until newer results replace them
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
    // oxlint-disable-next-line react/set-state-in-effect -- Records that the rows reached the registry, which the effect just did.
    setMountedKey(shownKey);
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
    const timer = window.setTimeout(() => {
      setSettledKey(shownKey);
    }, settleDelayMs);
    return () => {
      window.clearTimeout(timer);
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
    showMore: () => setExpandedQuery(normalizedQuery),
  };
}

function vcsRefPageAtom(targetKey: string, cursor: number | undefined) {
  const [environmentId, cwd, query] = JSON.parse(targetKey) as [EnvironmentId, string, string];
  return vcsEnvironment.listRefs({
    environmentId,
    input: {
      cwd,
      ...(query.length > 0 ? { query } : {}),
      ...(cursor === undefined ? {} : { cursor }),
      limit: VCS_REF_LIST_LIMIT,
    },
  });
}

/** Share the picker's first unfiltered page, including a request already in flight. */
export function readInitialBranchRefs(environmentId: EnvironmentId, cwd: string) {
  const page = vcsRefPageAtom(JSON.stringify([environmentId, cwd, ""]), undefined);
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, page).pipe(
      Effect.map((result) => result.refs),
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => []),
    ),
  );
}

const EMPTY_VCS_REF_PAGES_ATOM = Atom.make<
  ReadonlyArray<Atom.Type<ReturnType<typeof vcsRefPageAtom>>>
>([]).pipe(Atom.withLabel("web:vcs-ref-pages:empty"));

const vcsRefPagesAtom = Atom.family((pagesKey: string) => {
  const [targetKey, cursors] = JSON.parse(pagesKey) as [string, Array<number | null>];
  const pageAtoms = cursors.map((cursor) => vcsRefPageAtom(targetKey, cursor ?? undefined));
  return Atom.make((get) => pageAtoms.map((atom) => get(atom))).pipe(
    Atom.withLabel(`web:vcs-ref-pages:${pagesKey}`),
  );
});

export function usePaginatedBranches(target: VcsRefTarget, providedResolve?: MessageResolver) {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  // Leave unkeyed; mismatches already reset cursors, and a seeded key would break caching across the hook.
  const [pagination, setPagination] = useState<{
    readonly targetKey: string | null;
    readonly cursors: ReadonlyArray<number | undefined>;
  }>({
    targetKey: null,
    cursors: INITIAL_BRANCH_CURSORS,
  });
  const { environmentId, cwd } = target;
  const query = trimAsciiWhitespace(target.query ?? "");
  const targetKey =
    environmentId !== null && cwd !== null ? JSON.stringify([environmentId, cwd, query]) : null;
  const cursors = pagination.targetKey === targetKey ? pagination.cursors : INITIAL_BRANCH_CURSORS;
  const pagesKey = targetKey === null ? null : JSON.stringify([targetKey, cursors]);
  const results = useAtomValue(
    pagesKey === null ? EMPTY_VCS_REF_PAGES_ATOM : vcsRefPagesAtom(pagesKey),
  );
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
  const isLoadingFirstPage = data === null && isPending && failed === undefined;
  // A new search keeps showing the last refs from the same checkout until its first page arrives.
  const sourceKey = targetKey === null ? null : JSON.stringify([environmentId, cwd]);
  const [settled, setSettled] = useState<{
    readonly sourceKey: string;
    readonly results: typeof results;
    readonly data: VcsListRefsResult;
  } | null>(null);
  if (data !== null && sourceKey !== null && settled?.results !== results) {
    setSettled({ sourceKey, results, data });
  }
  const shownData = isLoadingFirstPage && settled?.sourceKey === sourceKey ? settled.data : data;
  const isFetchingNextPage = isPaginatedBranchesNextPagePending(results);
  const error =
    failed?._tag === "Failure"
      ? (() => {
          const cause = Cause.squash(failed.cause);
          return (
            (cause instanceof Error ? errorDisplayMessage(cause, resolve) : null) ??
            resolve(msg("Failed to load refs."))
          );
        })()
      : null;
  const refresh = () => {
    setPagination({ targetKey, cursors: INITIAL_BRANCH_CURSORS });
    if (targetKey !== null) {
      appAtomRegistry.refresh(vcsRefPageAtom(targetKey, undefined));
    }
  };
  const nextCursor = data?.nextCursor;
  const loadNext = () => {
    if (targetKey === null || nextCursor === null || nextCursor === undefined) {
      return;
    }
    setPagination((current) => {
      const currentCursors =
        current.targetKey === targetKey ? current.cursors : INITIAL_BRANCH_CURSORS;
      return currentCursors.includes(nextCursor)
        ? { targetKey, cursors: currentCursors }
        : { targetKey, cursors: [...currentCursors, nextCursor] };
    });
  };

  return {
    data: shownData,
    refs: shownData?.refs ?? EMPTY_REFS,
    error,
    isPending,
    isLoadingFirstPage,
    isFetchingNextPage,
    refresh,
    loadNext,
  };
}

type ProjectPathSearchTarget = ComposerPathSearchTarget & {
  readonly kind?: ProjectEntryKind | undefined;
  readonly imageOnly?: boolean | undefined;
};

function areProjectPathSearchTargetsEqual(
  left: ProjectPathSearchTarget,
  right: ProjectPathSearchTarget,
): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.cwd === right.cwd &&
    left.query === right.query &&
    left.kind === right.kind &&
    left.imageOnly === right.imageOnly
  );
}

export function useProjectPathSearch(
  target: ProjectPathSearchTarget,
  limit: number,
  options?: { readonly allowEmptyQuery?: boolean },
  providedResolve?: MessageResolver,
) {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  const allowEmptyQuery = options?.allowEmptyQuery === true;
  const normalizedTarget = {
    environmentId: target.environmentId,
    cwd: target.cwd,
    query: target.query == null ? null : target.query.trim(),
    kind: target.kind,
    imageOnly: target.imageOnly,
  };
  const debouncedTarget = useDebouncedValue(normalizedTarget, PROJECT_PATH_SEARCH_DEBOUNCE_MS);
  const fileAccess = useFilesystemReadAccess(debouncedTarget.environmentId, resolve);
  const { canReadFiles } = fileAccess;
  const searchTarget =
    debouncedTarget.environmentId !== null &&
    debouncedTarget.cwd !== null &&
    debouncedTarget.query !== null &&
    (allowEmptyQuery || debouncedTarget.query.length > 0)
      ? {
          environmentId: debouncedTarget.environmentId,
          input: {
            cwd: debouncedTarget.cwd,
            query: debouncedTarget.query.slice(0, 256).replace(/[\uD800-\uDBFF]$/, ""),
            limit,
            ...(debouncedTarget.kind ? { kind: debouncedTarget.kind } : {}),
            ...(debouncedTarget.imageOnly ? { imageOnly: true } : {}),
          },
        }
      : null;
  const result = useEnvironmentQuery(
    canReadFiles && searchTarget !== null ? projectEnvironment.searchEntries(searchTarget) : null,
    resolve,
  );
  const hasTarget = searchTarget !== null;
  // A new query keeps showing the last entries from the same folder until its answer arrives.
  const sourceKey =
    searchTarget === null
      ? null
      : JSON.stringify([
          searchTarget.environmentId,
          searchTarget.input.cwd,
          debouncedTarget.kind ?? null,
          debouncedTarget.imageOnly === true,
        ]);
  const [settled, setSettled] = useState<{
    readonly sourceKey: string;
    readonly data: NonNullable<typeof result.data>;
    readonly target: typeof debouncedTarget;
  } | null>(null);
  if (result.data !== null && sourceKey !== null && settled?.data !== result.data) {
    setSettled({ sourceKey, data: result.data, target: debouncedTarget });
  }
  const kept =
    result.data === null && result.isPending && !result.error && settled?.sourceKey === sourceKey
      ? settled
      : null;
  const shownData = kept?.data ?? result.data;
  // Kept entries answer the earlier query, so stale picks stay rejectable by their target.
  const shownTarget = kept?.target ?? debouncedTarget;

  return {
    entries: shownData?.entries ?? EMPTY_PROJECT_ENTRIES,
    error:
      !hasTarget || fileAccess.isPending
        ? null
        : canReadFiles
          ? result.error
          : (fileAccess.error ?? resolve(msg("This connection cannot search host files."))),
    isPending:
      !areProjectPathSearchTargetsEqual(normalizedTarget, debouncedTarget) ||
      (hasTarget && (fileAccess.isPending || result.isPending)),
    searchedTarget: shownTarget,
    searchedQuery: shownTarget.query ?? "",
    truncated: shownData?.truncated ?? false,
    refresh: result.refresh,
  };
}

export function useComposerPathSearch(
  target: ComposerPathSearchTarget,
  providedResolve?: MessageResolver,
) {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  return useProjectPathSearch(
    target,
    COMPOSER_PATH_SEARCH_LIMIT,
    { allowEmptyQuery: true },
    resolve,
  );
}

interface ProjectContentSearchTarget {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly useRegex: boolean;
}

export function useProjectContentSearch(
  target: ProjectContentSearchTarget,
  providedResolve?: MessageResolver,
) {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  const hasTarget = target.environmentId !== null && target.cwd !== null;
  const fileAccess = useFilesystemReadAccess(target.environmentId, resolve);
  const canReadFiles = hasTarget && fileAccess.canReadFiles;
  const isCheckingAccess = hasTarget && fileAccess.isPending;
  // Preserve query whitespace; trim only to detect blank input.
  const query = target.query;
  const hasQuery = query.trim().length > 0;
  const queryTooLong = query.length > PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH;
  const debouncedQuery = useDebouncedValue(query, PROJECT_CONTENT_SEARCH_DEBOUNCE_MS);
  const result = useEnvironmentQuery(
    canReadFiles &&
      target.environmentId !== null &&
      target.cwd !== null &&
      hasQuery &&
      !queryTooLong &&
      debouncedQuery.trim().length > 0 &&
      debouncedQuery.length <= PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH
      ? projectContentSearch({
          environmentId: target.environmentId,
          input: {
            cwd: target.cwd,
            query: debouncedQuery,
            limit: PROJECT_CONTENT_SEARCH_LIMIT,
            caseSensitive: target.caseSensitive,
            wholeWord: target.wholeWord,
            useRegex: target.useRegex,
          },
        })
      : null,
    resolve,
  );
  // A longer query keeps showing the last matches for the same folder and options until it answers.
  const sourceKey = JSON.stringify([
    target.environmentId,
    target.cwd,
    target.caseSensitive,
    target.wholeWord,
    target.useRegex,
  ]);
  const [settled, setSettled] = useState<{
    readonly sourceKey: string;
    readonly data: NonNullable<typeof result.data>;
  } | null>(null);
  if (result.data !== null && settled?.data !== result.data) {
    setSettled({ sourceKey, data: result.data });
  }
  const shownData =
    result.data ??
    (result.isPending && !result.error && settled?.sourceKey === sourceKey ? settled.data : null);
  // Only once the timeout has come back: a refresh restarts a search still in flight.
  const settledScanTimeout =
    !result.isPending &&
    isProjectSearchContentsError(result.failure) &&
    result.failure.failure === "search_index_scan_timed_out"
      ? result.failure
      : null;
  const { refresh } = result;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retry timer: nothing tells the client when the server's first scan ends
  useEffect(() => {
    if (settledScanTimeout === null) return;
    const timer = window.setTimeout(refresh, PROJECT_CONTENT_SEARCH_SCAN_RETRY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [refresh, settledScanTimeout]);

  return {
    canReadFiles,
    isCheckingAccess,
    matches: shownData?.matches ?? EMPTY_CONTENT_MATCHES,
    error:
      !hasTarget || isCheckingAccess
        ? null
        : !canReadFiles
          ? (fileAccess.error ?? resolve(msg("This connection cannot search host files.")))
          : queryTooLong
            ? resolve(
                msg`Search is limited to ${{ count: PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH }} characters.`,
              )
            : result.error,
    isPending:
      isCheckingAccess ||
      (canReadFiles && hasQuery && !queryTooLong && (query !== debouncedQuery || result.isPending)),
    hasQuery,
    truncated: shownData?.truncated ?? false,
    invalidRegex: target.useRegex && shownData?.regexFallbackError !== undefined,
  };
}

export function useCheckpointDiff(
  target: CheckpointDiffTarget,
  options?: { readonly enabled?: boolean },
) {
  const enabled =
    options?.enabled !== false &&
    target.environmentId !== null &&
    target.threadId !== null &&
    target.fromTurnCount !== null &&
    target.toTurnCount !== null;
  const fullThreadTarget =
    enabled && target.fromTurnCount === 0
      ? {
          environmentId: target.environmentId!,
          input: {
            threadId: target.threadId!,
            toTurnCount: target.toTurnCount!,
            ignoreWhitespace: target.ignoreWhitespace,
          },
        }
      : null;
  const turnTarget =
    enabled && target.fromTurnCount !== 0
      ? {
          environmentId: target.environmentId!,
          input: {
            threadId: target.threadId!,
            fromTurnCount: target.fromTurnCount!,
            toTurnCount: target.toTurnCount!,
            ignoreWhitespace: target.ignoreWhitespace,
          },
        }
      : null;
  const fullThread = useEnvironmentQuery(
    fullThreadTarget === null ? null : orchestrationEnvironment.fullThreadDiff(fullThreadTarget),
  );
  const turn = useEnvironmentQuery(
    turnTarget === null ? null : orchestrationEnvironment.turnDiff(turnTarget),
  );
  return fullThreadTarget === null ? turn : fullThread;
}

/** Reads one item's detail from somewhere other than the environment, as the guest page does. */
export type TurnItemDetailSource = (input: {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
}) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2GetTurnItemResult, unknown>>;

export function useTurnItemDetail(
  target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
    readonly revision: string;
  } | null,
  source?: TurnItemDetailSource,
) {
  const input =
    target === null
      ? null
      : { threadId: target.threadId, itemId: target.itemId, revision: target.revision };
  return useEnvironmentQuery<OrchestrationV2GetTurnItemResult, unknown>(
    target === null || input === null
      ? null
      : source
        ? source(input)
        : orchestrationEnvironment.turnItem({ environmentId: target.environmentId, input }),
  );
}
