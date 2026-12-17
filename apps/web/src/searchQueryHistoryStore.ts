import { create } from "zustand";
import {
  readSearchQueryHistory,
  rememberSearchQuery,
} from "@t3tools/client-runtime/search-query-history";

import { subscribeLocalStorageKey } from "./hooks/useLocalStorage";

const STORAGE_KEY = "t3code:thread-search-history:v1";
let lastStoredValue: string | null | undefined;

function readQueries(fallback: ReadonlyArray<string>): ReadonlyArray<string> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === lastStoredValue) return fallback;
    lastStoredValue = raw;
    const saved: unknown = JSON.parse(raw ?? "null");
    const state = saved && typeof saved === "object" && "state" in saved ? saved.state : null;
    return readSearchQueryHistory(
      state && typeof state === "object" && "queries" in state ? state.queries : undefined,
    );
  } catch {
    return fallback;
  }
}

function persistQueries(queries: ReadonlyArray<string>) {
  try {
    const raw = JSON.stringify({ state: { queries }, version: 0 });
    window.localStorage.setItem(STORAGE_KEY, raw);
    lastStoredValue = raw;
  } catch {}
}

export const useSearchQueryHistoryStore = create<{
  readonly queries: ReadonlyArray<string>;
  readonly remember: (query: string) => void;
  readonly clear: () => void;
}>()((set, get) => {
  const update = (queries: ReadonlyArray<string>) => {
    set({ queries });
    persistQueries(queries);
  };
  return {
    queries: readQueries([]),
    remember: (query) => update(rememberSearchQuery(readQueries(get().queries), query)),
    clear: () => update([]),
  };
});

if (typeof window !== "undefined") {
  const unsubscribe = subscribeLocalStorageKey(STORAGE_KEY, () => {
    useSearchQueryHistoryStore.setState((state) => ({ queries: readQueries(state.queries) }));
  });
  import.meta.webpackHot?.dispose(unsubscribe);
}
