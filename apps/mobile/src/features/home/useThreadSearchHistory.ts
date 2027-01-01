import { useAtomValue } from "@effect/atom-react";
import { rememberSearchQuery } from "@t3tools/client-runtime/search-query-history";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useStableCallback } from "../../lib/useStableCallback";

export function useRememberThreadSearch() {
  const save = useAtomCommand(saveMobilePreferences);
  // Row select handlers capture this; a fresh function each render defeated row memoization.
  return useStableCallback((query: string) => {
    if (query.trim().length === 0) return;
    void save({
      transform: (current) => ({
        threadSearchHistory: rememberSearchQuery(current.threadSearchHistory ?? [], query),
      }),
    });
  });
}

export function useThreadSearchHistory() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const queries = AsyncResult.isSuccess(preferences)
    ? (preferences.value.threadSearchHistory ?? [])
    : [];
  const save = useAtomCommand(saveMobilePreferences);
  const clear = () => {
    void save({ threadSearchHistory: [] });
  };
  return { queries, clear };
}
