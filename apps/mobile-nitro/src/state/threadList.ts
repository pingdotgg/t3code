import { useAtomValue } from "@effect/atom-react";
import {
  deadlineStore,
  minuteTick,
  subscribeServerClock,
  toClientClock,
} from "@t3tools/client-runtime/clock";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { createEnvironmentSummaryAtoms } from "@t3tools/client-runtime/state/presentation";
import {
  createEnvironmentServerConfigsAtom,
  createEnvironmentShellSummaryAtom,
} from "@t3tools/client-runtime/state/shell";
import { nextSnoozeWakeAfter } from "@t3tools/client-runtime/state/thread-list";
import { createThreadListEnvironmentsAtom } from "@t3tools/client-runtime/state/thread-list-environments";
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
import {
  createWorkspaceConnectionAtoms,
  isEnvironmentShellPending,
  projectWorkspaceState,
} from "@t3tools/client-runtime/state/workspace";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  THREAD_SEARCH_QUERY_MAX_LENGTH,
} from "@t3tools/contracts";
import { messageSearchTokens } from "@t3tools/shared/paletteSearch";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useState, useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentCatalog, environmentPresentations, environmentShell } from "./environments.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";

export interface OperateScopeState {
  readonly canOperate: boolean;
  readonly denied: boolean;
}

export const environmentOperateScopesAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const scopes = new Map<EnvironmentId, OperateScopeState>();
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    const session = get(environmentSession.sessionStateAtom(environmentId));
    const canOperate = sessionHasScope(session, AuthOrchestrationOperateScope);
    scopes.set(environmentId, {
      canOperate,
      denied: AsyncResult.isSuccess(session) && !canOperate,
    });
  }
  return scopes;
});

export const environmentServerConfigsAtom = createEnvironmentServerConfigsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const { connectedEnvironmentIdsAtom } = createEnvironmentSummaryAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

/** Each environment's providers, machine, snooze presets and the row actions it supports. */
export const threadListEnvironmentsAtom = createThreadListEnvironmentsAtom(
  environmentServerConfigsAtom,
  connectedEnvironmentIdsAtom,
);

export const workspaceConnections = createWorkspaceConnectionAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  networkStatusValueAtom: environmentCatalog.networkStatusValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

export const threadShellSyncAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const live = [];
  let enabledCount = 0;
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    enabledCount += 1;
    const entry = catalog.entries.get(environmentId);
    if (entry !== undefined && get(environmentShell.statusAtom(environmentId)) === "live") {
      live.push({ environmentId, registration: entry.target._tag });
    }
  }
  return { live, allLive: enabledCount > 0 && live.length === enabledCount };
});

const environmentShellSummaryAtom = createEnvironmentShellSummaryAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  shellStateValueAtom: environmentShell.stateValueAtom,
  leftOutEnvironmentIdsAtom: workspaceConnections.leftOutEnvironmentIdsAtom,
});

// A disconnected environment's retries also leave its shell synchronizing.
const hasSyncingConnectedEnvironmentAtom = Atom.make((get) =>
  get(workspaceConnections.environmentsAtom).some(
    (environment) =>
      environment.isEnabled &&
      environment.connectionState === "connected" &&
      isEnvironmentShellPending(get(environmentShell.stateValueAtom(environment.environmentId))),
  ),
).pipe(Atom.withLabel("nitro:has-syncing-connected-environment"));

/** apps/mobile's workspace state: what the Chats header and empty list report. */
export const workspaceStateAtom = Atom.make((get) =>
  projectWorkspaceState({
    isReady: get(workspaceConnections.isReadyAtom),
    networkStatus: get(environmentCatalog.networkStatusValueAtom),
    environments: get(workspaceConnections.environmentsAtom),
    shellSummary: get(environmentShellSummaryAtom),
    hasSyncingConnectedEnvironment: get(hasSyncingConnectedEnvironmentAtom),
  }),
).pipe(Atom.withLabel("nitro:workspace-state"));

const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

const threadSearch = createThreadSearchResultsAtomFamily({
  getSearchAtom: (environmentId, input) =>
    orchestrationEnvironment.threadSearch({ environmentId, input }),
  labelPrefix: "nitro:thread-search",
});

const THREAD_SEARCH_DEBOUNCE_MS = 120;
const THREAD_SEARCH_MULTI_ENV_DEBOUNCE_MS = 180;
const NO_MATCHES: ReadonlyArray<EnvironmentThreadSearchMatch> = Object.freeze([]);
const EMPTY_SEARCH_ATOM = Atom.make<ThreadSearchResultsState>({
  matches: NO_MATCHES,
  isLoading: false,
  failed: false,
  rows: [],
});

function useDebouncedValue<A>(value: A, delayMs: number): A {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

/**
 * apps/mobile's useThreadSearch: message matches for `query` from the given environments, the
 * query they answer (which lags the typed one while a search runs), and whether it is pending or
 * failed everywhere. Shells here keep every settled thread, so there are no older rows to search.
 */
export function useThreadSearch(
  environmentIds: ReadonlyArray<EnvironmentId>,
  query: string,
  scope: ThreadSearchScope = {},
): {
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly query: string;
  readonly isPending: boolean;
  /** False until the last answer (or the settle window) has rendered once, so every timely environment ranks first. */
  readonly isSettled: boolean;
  readonly failed: boolean;
} {
  const normalizedQuery = query.trim().slice(0, THREAD_SEARCH_QUERY_MAX_LENGTH).trim();
  const projectIdsByEnvironment = scope.projectIdsByEnvironment;
  // An environment with none of the scoped projects is never asked.
  const scopedEnvironmentCount =
    projectIdsByEnvironment === undefined
      ? environmentIds.length
      : environmentIds.filter(
          (environmentId) => (projectIdsByEnvironment[environmentId]?.length ?? 0) > 0,
        ).length;
  const debouncedQuery = useDebouncedValue(
    normalizedQuery,
    scopedEnvironmentCount > 1 ? THREAD_SEARCH_MULTI_ENV_DEBOUNCE_MS : THREAD_SEARCH_DEBOUNCE_MS,
  );
  // Messages need a word of three or more letters.
  const canSearch =
    scopedEnvironmentCount > 0 && messageSearchTokens(normalizedQuery).long.length > 0;
  const settledQuery = canSearch && normalizedQuery === debouncedQuery ? debouncedQuery : null;
  const searchKeyOf = (searchQuery: string) =>
    makeThreadSearchKey(environmentIds, searchQuery, scope);
  const searchKey = settledQuery === null ? null : searchKeyOf(settledQuery);
  const result = useAtomValue(
    searchKey === null ? EMPTY_SEARCH_ATOM : threadSearch.results(searchKey),
  );
  const isPending = canSearch && (normalizedQuery !== debouncedQuery || result.isLoading);
  const failed = settledQuery !== null && !result.isLoading && result.failed;
  const ready =
    settledQuery !== null && (!result.isLoading || result.matches.length > 0)
      ? { query: settledQuery, matches: result.matches }
      : null;
  const [previous, setPrevious] = useState<SettledThreadSearch | null>(null);
  if (ready !== null && previous?.matches !== ready.matches) setPrevious(ready);
  const visible = canSearch
    ? visibleThreadSearch(normalizedQuery, ready, previous)
    : { query: "", matches: NO_MATCHES };
  const shownKey = visible.query === "" ? null : searchKeyOf(visible.query);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  if (settledKey !== null && settledKey !== shownKey) setSettledKey(null);
  // The lock lags one macrotask behind the last answer, so that answer still ranks unlocked.
  const settleDelayMs =
    shownKey === null || shownKey !== searchKey || settledKey === shownKey
      ? null
      : result.isLoading
        ? THREAD_SEARCH_SETTLE_MS
        : 0;
  useEffect(() => {
    if (settleDelayMs === null || shownKey === null) return;
    const timer = setTimeout(() => setSettledKey(shownKey), settleDelayMs);
    return () => clearTimeout(timer);
  }, [settleDelayMs, shownKey]);
  return {
    matches: visible.matches,
    query: visible.query,
    isPending,
    isSettled: shownKey !== null && settledKey === shownKey,
    failed,
  };
}

/** Re-renders once when `deadlineMs` (epoch ms) is reached; `null` never passes. */
export function useDeadlinePassed(deadlineMs: number | null): boolean {
  const store = deadlineStore(deadlineMs);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/** `useDeadlinePassed` for a deadline the environment's host set, read on this device's clock. */
export function useHostDeadlinePassed(
  environmentId: EnvironmentId,
  hostMs: number | null,
): boolean {
  const read = () => (hostMs === null ? null : toClientClock(environmentId, hostMs));
  return useDeadlinePassed(useSyncExternalStore(subscribeServerClock, read, read));
}

/** `Date.now()` captured at mount and re-read once `deadlineMs` passes. */
export function useNowAfter(deadlineMs: number | null): number {
  const passed = useDeadlinePassed(deadlineMs);
  const readNow = () => ({ deadlineMs, passed, nowMs: Date.now() });
  const [snapshot, setSnapshot] = useState(readNow);
  // Recycled cells switch between already-passed deadlines; only re-read when a deadline activates or passes.
  if (
    snapshot.passed !== passed ||
    (deadlineMs !== null &&
      (passed ? snapshot.nowMs < deadlineMs : snapshot.deadlineMs !== deadlineMs))
  ) {
    setSnapshot(readNow);
  }
  return snapshot.nowMs;
}

/**
 * apps/mobile's useThreadListNow: the list's clock as ISO, advancing each wall-clock minute and
 * the moment a snooze expires, so rows re-partition on time.
 */
export function useThreadListNow(
  threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>,
): string {
  const minuteMs = Date.parse(
    `${useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot, minuteTick.getSnapshot)}:00Z`,
  );
  const [latestMs, setLatestMs] = useState(minuteMs);
  const afterWakeMs = useNowAfter(nextSnoozeWakeAfter(threads, Math.max(minuteMs, latestMs)));
  const nowMs = Math.max(minuteMs, afterWakeMs, latestMs);
  if (nowMs !== latestMs) setLatestMs(nowMs);
  return new Date(nowMs).toISOString();
}
