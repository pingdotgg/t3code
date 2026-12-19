import {
  deduplicateRepositories,
  isRemoteCloneUrl,
  rankRemoteSearchRepositories,
  rankRepositories,
  type RankedRepositoryMatch,
} from "@t3tools/client-runtime/operations/projects";
import {
  SOURCE_CONTROL_REPOSITORY_LIST_MAX_LIMIT,
  SOURCE_CONTROL_REPOSITORY_SEARCH_QUERY_MAX_LENGTH,
  type EnvironmentId,
  type SourceControlProviderKind,
  type SourceControlRepositorySummary,
} from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { useMessages } from "gt-react";

import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useStableCallback } from "~/hooks/useStableCallback";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { errorMessage } from "./CommandPalette.logic";

const REPOSITORY_PRELOAD_LIMIT = SOURCE_CONTROL_REPOSITORY_LIST_MAX_LIMIT;
const REPOSITORY_REMOTE_SEARCH_LIMIT = 25;
const REMOTE_SEARCH_DEBOUNCE_MS = 300;
const REMOTE_SEARCH_MIN_QUERY_LENGTH = 2;
const REMOTE_SEARCH_MAX_QUERY_LENGTH = SOURCE_CONTROL_REPOSITORY_SEARCH_QUERY_MAX_LENGTH;

export interface UseRemoteRepositoryPickerInput {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly provider: SourceControlProviderKind | null;
  /** Changes whenever the provider's host, account, or auth status changes. */
  readonly accountKey: string | null;
  readonly query: string;
}

interface PreloadState {
  readonly contextKey: string;
  readonly status: "idle" | "loading" | "ready" | "unsupported" | "error";
  readonly repositories: ReadonlyArray<SourceControlRepositorySummary>;
  readonly error: string | null;
}

interface RemoteSearchState {
  readonly contextKey: string;
  readonly query: string;
  readonly status: "cancelled" | "loading" | "ready" | "unsupported" | "error";
  readonly repositories: ReadonlyArray<SourceControlRepositorySummary>;
  readonly error: string | null;
}

export interface RemoteRepositoryPickerState {
  /** Null while initial preload is still pending or disabled; false when provider lacks listing. */
  readonly supportsCatalog: boolean | null;
  readonly isPreloading: boolean;
  readonly preloadError: string | null;
  readonly hasPreloadedRepositories: boolean;
  readonly localMatches: ReadonlyArray<RankedRepositoryMatch>;
  readonly remoteMatches: ReadonlyArray<RankedRepositoryMatch>;
  readonly isSearchingRemote: boolean;
  readonly remoteSearchSettled: boolean;
  readonly remoteSearchError: string | null;
  readonly canTriggerRemoteSearch: boolean;
  readonly triggerRemoteSearch: (rawQuery?: string) => Promise<void>;
}

export function useRemoteRepositoryPicker(
  input: UseRemoteRepositoryPickerInput,
): RemoteRepositoryPickerState {
  const messages = useMessages();
  const listRepositories = useAtomQueryRunner(sourceControlEnvironment.repositories, {
    reportFailure: false,
  });
  const searchRepositories = useAtomQueryRunner(sourceControlEnvironment.searchRepositories, {
    reportFailure: false,
  });

  const [preloadState, setPreloadState] = useState<PreloadState | null>(null);
  const [remoteSearchState, setRemoteSearchState] = useState<RemoteSearchState | null>(null);
  const preloadRequestRef = useRef(0);
  const searchRequestRef = useRef(0);
  const lastQueryRef = useRef("");
  const debounceTimerRef = useRef<number | null>(null);

  const contextKey =
    input.enabled && input.environmentId !== null && input.provider !== null
      ? `${input.environmentId}\u0000${input.provider}\u0000${input.accountKey ?? ""}`
      : null;
  const [previousContextKey, setPreviousContextKey] = useState<string | null>(contextKey);
  if (previousContextKey !== contextKey) {
    setPreviousContextKey(contextKey);
    setRemoteSearchState(null);
    if (contextKey === null) {
      setPreloadState(null);
    }
  }
  const trimmedQuery = input.query.trim();

  const clearDebounceTimer = useStableCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  });

  const runPreload = useStableCallback(
    async (
      targetContextKey: string,
      environmentId: EnvironmentId,
      provider: SourceControlProviderKind,
    ) => {
      const requestId = ++preloadRequestRef.current;
      setPreloadState({
        contextKey: targetContextKey,
        status: "loading",
        repositories: [],
        error: null,
      });
      const result = await listRepositories({
        environmentId,
        input: {
          provider,
          limit: REPOSITORY_PRELOAD_LIMIT,
        },
      });
      if (requestId !== preloadRequestRef.current) return;
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) {
          setPreloadState({
            contextKey: targetContextKey,
            status: "idle",
            repositories: [],
            error: null,
          });
          return;
        }
        setPreloadState({
          contextKey: targetContextKey,
          status: "error",
          repositories: [],
          error: errorMessage(squashAtomCommandFailure(result), messages),
        });
        return;
      }
      if (!result.value.supported) {
        setPreloadState({
          contextKey: targetContextKey,
          status: "unsupported",
          repositories: [],
          error: null,
        });
        return;
      }
      setPreloadState({
        contextKey: targetContextKey,
        status: "ready",
        repositories: result.value.repositories,
        error: null,
      });
    },
  );

  const triggerRemoteSearch = useStableCallback(async (rawQuery?: string): Promise<void> => {
    clearDebounceTimer();
    const targetQuery = (rawQuery ?? trimmedQuery).trim();
    if (
      contextKey === null ||
      input.environmentId === null ||
      input.provider === null ||
      targetQuery.length === 0 ||
      targetQuery.length > REMOTE_SEARCH_MAX_QUERY_LENGTH
    ) {
      return;
    }
    const requestId = ++searchRequestRef.current;
    setRemoteSearchState({
      contextKey,
      query: targetQuery,
      status: "loading",
      repositories: [],
      error: null,
    });
    const result = await searchRepositories({
      environmentId: input.environmentId,
      input: {
        provider: input.provider,
        query: targetQuery,
        limit: REPOSITORY_REMOTE_SEARCH_LIMIT,
      },
    });
    if (requestId !== searchRequestRef.current) return;
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) {
        setRemoteSearchState({
          contextKey,
          query: targetQuery,
          status: "cancelled",
          repositories: [],
          error: null,
        });
        return;
      }
      setRemoteSearchState({
        contextKey,
        query: targetQuery,
        status: "error",
        repositories: [],
        error: errorMessage(squashAtomCommandFailure(result), messages),
      });
      return;
    }
    if (!result.value.supported) {
      setRemoteSearchState({
        contextKey,
        query: targetQuery,
        status: "unsupported",
        repositories: [],
        error: null,
      });
      return;
    }
    setRemoteSearchState({
      contextKey,
      query: targetQuery,
      status: "ready",
      repositories: result.value.repositories,
      error: null,
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches recent repositories when entering the picker or switching account/environment and cancels stale responses on teardown
  useEffect(() => {
    clearDebounceTimer();
    searchRequestRef.current += 1;
    if (contextKey === null || input.environmentId === null || input.provider === null) {
      preloadRequestRef.current += 1;
      return;
    }
    void runPreload(contextKey, input.environmentId, input.provider);
    return () => {
      clearDebounceTimer();
      preloadRequestRef.current += 1;
      searchRequestRef.current += 1;
    };
  }, [clearDebounceTimer, contextKey, input.environmentId, input.provider, runPreload]);

  const activePreload =
    contextKey !== null && preloadState?.contextKey === contextKey ? preloadState : null;
  const localMatches =
    activePreload?.status === "ready"
      ? rankRepositories(activePreload.repositories, input.query)
      : [];

  const activeRemoteSearch =
    contextKey !== null &&
    remoteSearchState !== null &&
    remoteSearchState.contextKey === contextKey &&
    remoteSearchState.query === trimmedQuery
      ? remoteSearchState
      : null;

  const shouldAutoSearchRemote =
    contextKey !== null &&
    activePreload?.status === "ready" &&
    trimmedQuery.length >= REMOTE_SEARCH_MIN_QUERY_LENGTH &&
    trimmedQuery.length <= REMOTE_SEARCH_MAX_QUERY_LENGTH &&
    !isRemoteCloneUrl(trimmedQuery) &&
    localMatches.length === 0 &&
    activeRemoteSearch === null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounced remote search fallback when local fuzzy filtering finds no matches
  useEffect(() => {
    clearDebounceTimer();
    if (!shouldAutoSearchRemote) return;
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      void triggerRemoteSearch(trimmedQuery);
    }, REMOTE_SEARCH_DEBOUNCE_MS);
    return () => {
      clearDebounceTimer();
    };
  }, [clearDebounceTimer, shouldAutoSearchRemote, triggerRemoteSearch, trimmedQuery]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates any in-flight remote search when the typed query changes
  useEffect(() => {
    if (lastQueryRef.current !== trimmedQuery) {
      lastQueryRef.current = trimmedQuery;
      searchRequestRef.current += 1;
    }
  }, [trimmedQuery]);

  const remoteUnique =
    activeRemoteSearch?.status === "ready"
      ? deduplicateRepositories(
          localMatches.map((entry) => entry.repository),
          activeRemoteSearch.repositories,
        )
      : [];
  const remoteMatches =
    remoteUnique.length > 0 ? rankRemoteSearchRepositories(remoteUnique, trimmedQuery) : [];

  const supportsCatalog =
    contextKey === null ||
    activePreload === null ||
    activePreload.status === "loading" ||
    activePreload.status === "idle"
      ? null
      : activePreload.status !== "unsupported" && activeRemoteSearch?.status !== "unsupported";

  const isPreloading =
    contextKey !== null && (activePreload === null || activePreload.status === "loading");
  const isSearchingRemote = activeRemoteSearch?.status === "loading";
  const remoteSearchSettled =
    activeRemoteSearch?.status === "ready" || activeRemoteSearch?.status === "unsupported";
  const canTriggerRemoteSearch =
    contextKey !== null &&
    supportsCatalog !== false &&
    trimmedQuery.length > 0 &&
    trimmedQuery.length <= REMOTE_SEARCH_MAX_QUERY_LENGTH &&
    !isRemoteCloneUrl(trimmedQuery) &&
    !isSearchingRemote &&
    !remoteSearchSettled;

  return {
    supportsCatalog,
    isPreloading,
    preloadError: activePreload?.status === "error" ? activePreload.error : null,
    hasPreloadedRepositories:
      activePreload?.status === "ready" && activePreload.repositories.length > 0,
    localMatches,
    remoteMatches,
    isSearchingRemote,
    remoteSearchSettled,
    remoteSearchError: activeRemoteSearch?.status === "error" ? activeRemoteSearch.error : null,
    canTriggerRemoteSearch,
    triggerRemoteSearch,
  };
}
