import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  readSearchQueryHistory,
  rememberSearchQuery,
} from "@t3tools/client-runtime/search-query-history";

import { resolveStorage } from "./lib/storage";

export const useSearchQueryHistoryStore = create<{
  readonly queries: ReadonlyArray<string>;
  readonly remember: (query: string) => void;
  readonly clear: () => void;
}>()(
  persist(
    (set) => ({
      queries: [],
      remember: (query) => set((state) => ({ queries: rememberSearchQuery(state.queries, query) })),
      clear: () => set({ queries: [] }),
    }),
    {
      name: "t3code:thread-search-history:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      merge: (persisted, current) => ({
        ...current,
        queries: readSearchQueryHistory(
          persisted && typeof persisted === "object" && "queries" in persisted
            ? persisted.queries
            : undefined,
        ),
      }),
    },
  ),
);
